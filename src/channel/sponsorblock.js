/*
 * SponsorBlock segment skipping for YouTube items.
 *
 * Segments come from the SponsorBlock API (sponsor.ajay.app) and who acts on
 * them depends on who owns the clock:
 *
 *   - No leader: the server owns the clock (PlaylistModule._leadLoop), so the
 *     server skips.  It moves media.currentTime past the segment and sends a
 *     mediaUpdate at once; every client is then far behind and seeks forward
 *     through the normal sync path.  No client change is involved.
 *   - Leader assigned: the leader's player is the clock and the server only
 *     relays it, so a server-side skip would be undone by the leader's next
 *     report.  Instead the segments are sent to clients and the LEADER'S client
 *     skips (www/js/sponsorblock.js), then reports the new time.
 *
 * Both paths seek only while the playhead is INSIDE a segment and skip each
 * segment at most once per play, so they coexist with a leader running the
 * SponsorBlock extension (whichever skips first, the other finds the playhead
 * already past the segment) and a leader who rewinds into a segment on purpose
 * gets to watch it.
 *
 * Only "skip" segments are used: mute has nothing to piggyback on, and
 * full/poi/chapter are not skips.
 */
const https = require("https");
const crypto = require("crypto");

const ChannelModule = require("./module");
const Config = require("../config");
const { formatTime } = require("../utilities");

const LOGGER = require("@calzoneman/jsli")("sponsorblock");

/* Categories that support the "skip" action type */
const CATEGORIES = [
    "sponsor",
    "selfpromo",
    "interaction",
    "intro",
    "outro",
    "preview",
    "hook",
    "filler",
    "music_offtopic"
];

const CATEGORY_LABELS = {
    sponsor: "sponsor",
    selfpromo: "self-promotion",
    interaction: "interaction reminder",
    intro: "intro",
    outro: "outro",
    preview: "preview",
    hook: "hook",
    filler: "filler",
    music_offtopic: "non-music section"
};

const CACHE_TTL = 60 * 60 * 1000;
const CACHE_MAX = 500;
const FETCH_TIMEOUT = 5000;
const MAX_BODY = 2 * 1024 * 1024;
/*
 * A segment submitted against a different cut of the video (re-upload, edit)
 * would skip the wrong content, so segments whose recorded duration disagrees
 * with ours by more than this are dropped.
 */
const DURATION_TOLERANCE = 5;
/* Not worth a seek (and a rebuffer for every viewer) for less than this */
const MIN_SKIP = 1;

const cache = new Map();
const pending = new Map();

function apiUrl() {
    return String(Config.get("sponsorblock.api-url")).replace(/\/+$/, "");
}

function globallyEnabled() {
    return Boolean(Config.get("sponsorblock.enabled"));
}

function sanitizeCategories(list) {
    if (!Array.isArray(list)) {
        return [];
    }

    const out = [];
    list.forEach(c => {
        if (CATEGORIES.includes(c) && !out.includes(c)) {
            out.push(c);
        }
    });
    return out;
}

/*
 * Parse a /api/skipSegments/<prefix> response body into plain segments for one
 * video.  The prefix endpoint returns every video sharing the hash prefix, so
 * the entry for `videoId` has to be picked out.  Everything here came over the
 * network and ends up broadcast to clients, so it is rebuilt field by field.
 */
function parseResponse(body, videoId) {
    let data;
    try {
        data = JSON.parse(body);
    } catch (error) {
        throw new Error("SponsorBlock returned invalid JSON");
    }

    if (!Array.isArray(data)) {
        throw new Error("SponsorBlock returned a non-array response");
    }

    const entry = data.find(v => v && v.videoID === videoId);
    if (!entry || !Array.isArray(entry.segments)) {
        return [];
    }

    const segments = [];
    entry.segments.forEach(s => {
        if (!s || s.actionType !== "skip" || !CATEGORIES.includes(s.category)) {
            return;
        }
        if (!Array.isArray(s.segment) || s.segment.length !== 2) {
            return;
        }

        const start = Number(s.segment[0]);
        const end = Number(s.segment[1]);
        if (!isFinite(start) || !isFinite(end) || start < 0 || end <= start) {
            return;
        }

        const uuid = String(s.UUID || "").replace(/[^A-Za-z0-9]/g, "").substring(0, 80);
        if (!uuid) {
            return;
        }

        const videoDuration = Number(s.videoDuration);
        segments.push({
            uuid,
            category: s.category,
            start,
            end,
            videoDuration: isFinite(videoDuration) && videoDuration > 0 ? videoDuration : 0
        });
    });

    return segments.sort((a, b) => a.start - b.start);
}

/*
 * Narrow a video's segments to what a channel acts on: its categories, and
 * nothing recorded against a different cut of the video.  Ends are clamped to
 * the duration so a skip never seeks past the end of the media.
 */
function filterSegments(segments, categories, duration) {
    return segments.filter(s => {
        if (!categories.includes(s.category)) {
            return false;
        }
        if (duration > 0 && s.videoDuration > 0 &&
                Math.abs(s.videoDuration - duration) > DURATION_TOLERANCE) {
            return false;
        }
        if (duration > 0 && s.start >= duration) {
            return false;
        }
        return true;
    }).map(s => ({
        uuid: s.uuid,
        category: s.category,
        start: s.start,
        end: duration > 0 ? Math.min(s.end, duration) : s.end
    }));
}

/* The segment to skip at time `t`, if any. */
function findSkip(segments, t, skipped) {
    for (const s of segments) {
        if (t >= s.start && t < s.end && !skipped.has(s.uuid) && s.end - t >= MIN_SKIP) {
            return s;
        }
    }
    return null;
}

function request(videoId) {
    const prefix = crypto.createHash("sha256").update(videoId).digest("hex").substring(0, 5);
    const query = "categories=" + encodeURIComponent(JSON.stringify(CATEGORIES)) +
            "&actionType=skip";
    const url = `${apiUrl()}/api/skipSegments/${prefix}?${query}`;

    return new Promise((resolve, reject) => {
        const req = https.get(url, { timeout: FETCH_TIMEOUT }, res => {
            if (res.statusCode === 404) {
                /* No segments for any video under this prefix */
                res.resume();
                resolve([]);
                return;
            }

            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`SponsorBlock returned HTTP ${res.statusCode}`));
                return;
            }

            let size = 0;
            const chunks = [];
            res.on("data", chunk => {
                size += chunk.length;
                if (size > MAX_BODY) {
                    req.destroy(new Error("SponsorBlock response too large"));
                    return;
                }
                chunks.push(chunk);
            });
            res.on("end", () => {
                try {
                    resolve(parseResponse(Buffer.concat(chunks).toString("utf8"), videoId));
                } catch (error) {
                    reject(error);
                }
            });
            res.on("error", reject);
        });

        req.on("timeout", () => req.destroy(new Error("SponsorBlock request timed out")));
        req.on("error", reject);
    });
}

/*
 * Segments for a video, cached per process (shared by every channel) and
 * coalesced so concurrent channels playing one video cost one request.
 * Failures are not cached; they resolve to no segments, i.e. nothing is
 * skipped.
 */
function fetchSegments(videoId) {
    const hit = cache.get(videoId);
    if (hit && Date.now() - hit.time < CACHE_TTL) {
        return Promise.resolve(hit.segments);
    }

    if (pending.has(videoId)) {
        return pending.get(videoId);
    }

    const p = request(videoId).then(segments => {
        cache.delete(videoId);
        cache.set(videoId, { time: Date.now(), segments });
        while (cache.size > CACHE_MAX) {
            cache.delete(cache.keys().next().value);
        }
        return segments;
    }).catch(error => {
        LOGGER.warn("Failed to fetch segments for %s: %s", videoId, error.message);
        return [];
    }).finally(() => {
        pending.delete(videoId);
    });

    pending.set(videoId, p);
    return p;
}

function SponsorBlockModule(_channel) {
    ChannelModule.apply(this, arguments);
    this.media = null;
    this.raw = null;
    this.segments = [];
    this.skipped = new Set();
}

SponsorBlockModule.prototype = Object.create(ChannelModule.prototype);

SponsorBlockModule.prototype.enabled = function () {
    return globallyEnabled() &&
        Boolean(this.channel.modules.options &&
                this.channel.modules.options.get("sponsorblock"));
};

SponsorBlockModule.prototype.categories = function () {
    return sanitizeCategories(this.channel.modules.options &&
            this.channel.modules.options.get("sponsorblock_categories"));
};

SponsorBlockModule.prototype.onPreMediaChange = function (data, cb) {
    /*
     * Never hold up the media change for the API: playback starts at once and
     * the segments follow.  The no-leader lead-in is 3 seconds, so a cached or
     * fast answer is in place before anything plays.
     */
    this.media = data && data.type === "yt" ? data : null;
    this.raw = null;
    this.segments = [];
    this.skipped = new Set();
    this._publish();
    this._load();
    cb(null, ChannelModule.PASSTHROUGH);
};

SponsorBlockModule.prototype._load = function () {
    if (!this.media || this.raw !== null || this._loading === this.media.id || !this.enabled()) {
        return;
    }

    const media = this.media;
    this._loading = media.id;
    fetchSegments(media.id).then(segments => {
        if (this._loading === media.id) {
            this._loading = null;
        }
        if (this.channel.dead || this.media !== media) {
            return;
        }
        this.raw = segments;
        this._publish();
    });
};

/* Recompute this channel's view of the current video and send it to clients. */
SponsorBlockModule.prototype._publish = function (users) {
    if (this.media && this.raw && this.enabled()) {
        this.segments = filterSegments(this.raw, this.categories(), this.media.seconds);
    } else {
        this.segments = [];
    }

    const payload = {
        id: this.media ? this.media.id : "",
        segments: this.segments
    };

    if (users) {
        users.forEach(u => u.socket.emit("sponsorSegments", payload));
    } else if (this.channel.users) {
        this.channel.broadcastAll("sponsorSegments", payload);
    }
};

/* Called by OptionsModule when the toggle or the category list changes. */
SponsorBlockModule.prototype.onOptionsChanged = function () {
    this._publish();
    this._load();
};

SponsorBlockModule.prototype.onUserPostJoin = function (user) {
    user.socket.on("sponsorSkipped", this.handleLeaderSkipped.bind(this, user));
    this._publish([user]);
};

/*
 * No-leader path: the segment PlaylistModule._leadLoop should skip right now,
 * given the media's current time.  The caller seeks and calls markSkipped().
 */
SponsorBlockModule.prototype.skipTarget = function (media) {
    if (!this.media || media !== this.media || media.paused || !this.enabled()) {
        return null;
    }
    return findSkip(this.segments, media.currentTime, this.skipped);
};

SponsorBlockModule.prototype.markSkipped = function (segment, byName) {
    this.skipped.add(segment.uuid);

    const what = CATEGORY_LABELS[segment.category] || segment.category;
    const span = `${formatTime(Math.floor(segment.start))}–${formatTime(Math.floor(segment.end))}`;
    this.channel.logger.log(`[playlist] SponsorBlock skipped ${segment.category} ${span}` +
            (byName ? ` (leader ${byName})` : ""));
    this.channel.broadcastAll("chatMsg", {
        username: "[sponsorblock]",
        msg: `Skipped ${what} (${span})`,
        meta: {
            addClass: "server-whisper",
            addClassToNameAndTimestamp: true
        },
        time: Date.now()
    });
};

/*
 * Leader path: the leader's client reports a skip it made so everyone gets the
 * same chat notice.  Only the current leader, only a segment of the current
 * video this channel actually sent, and only once per segment per play, so
 * the leader can't make the server announce anything else.
 */
SponsorBlockModule.prototype.handleLeaderSkipped = function (user, data) {
    const playlist = this.channel.modules.playlist;
    if (!playlist || playlist.leader !== user || !this.media) {
        return;
    }
    if (!data || typeof data !== "object" || data.id !== this.media.id ||
            typeof data.uuid !== "string") {
        return;
    }

    const segment = this.segments.find(s => s.uuid === data.uuid);
    if (!segment || this.skipped.has(segment.uuid)) {
        return;
    }

    this.markSkipped(segment, user.getName());
};

SponsorBlockModule.CATEGORIES = CATEGORIES;
SponsorBlockModule.sanitizeCategories = sanitizeCategories;
SponsorBlockModule.parseResponse = parseResponse;
SponsorBlockModule.filterSegments = filterSegments;
SponsorBlockModule.findSkip = findSkip;
SponsorBlockModule._cache = cache;

module.exports = SponsorBlockModule;
