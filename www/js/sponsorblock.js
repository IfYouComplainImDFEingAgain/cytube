/*
 * SponsorBlock, leader side.
 *
 * With no leader the server skips segments itself (src/channel/sponsorblock.js)
 * and clients just follow the sync.  With a leader, the leader's player IS the
 * clock and ignores mediaUpdate, so the skip has to happen here, in the
 * leader's browser; the new time then reaches everyone through the leader's
 * normal mediaUpdate.  Non-leaders never act on the segments.
 *
 * Like the server, this seeks only while the playhead is INSIDE a segment and
 * skips each segment at most once per play: a leader also running the
 * SponsorBlock extension is not fought (whichever skips first, the other finds
 * the playhead already past), and a leader who rewinds into a segment on
 * purpose gets to watch it.
 */
var SPONSORBLOCK = {
    id: null,         // video the segments belong to
    segments: [],
    skipped: {}       // uuid -> true, reset when a video starts
};

/* Not worth a seek for less than this; matches the server */
var SPONSORBLOCK_MIN_SKIP = 1;

function sponsorblockSetSegments(data) {
    if (!data || typeof data.id !== "string" || !Array.isArray(data.segments)) {
        return;
    }

    if (data.id !== SPONSORBLOCK.id) {
        SPONSORBLOCK.skipped = {};
    }
    SPONSORBLOCK.id = data.id;
    SPONSORBLOCK.segments = data.segments.filter(function (s) {
        return s && typeof s.uuid === "string" &&
            typeof s.start === "number" && typeof s.end === "number" &&
            s.end > s.start;
    });
}

/* A new play of a video (also a replay of the same one) re-arms every segment. */
function sponsorblockMediaChanged(data) {
    if (!data || data.id !== SPONSORBLOCK.id || !(data.currentTime > 0)) {
        SPONSORBLOCK.skipped = {};
    }
}

function sponsorblockFind(t) {
    for (var i = 0; i < SPONSORBLOCK.segments.length; i++) {
        var s = SPONSORBLOCK.segments[i];
        if (t >= s.start && t < s.end && !SPONSORBLOCK.skipped[s.uuid] &&
                s.end - t >= SPONSORBLOCK_MIN_SKIP) {
            return s;
        }
    }
    return null;
}

function sponsorblockTick() {
    if (!CLIENT.leader || !PLAYER || PLAYER.paused ||
            !CHANNEL.opts || !CHANNEL.opts.sponsorblock ||
            PLAYER.mediaType !== "yt" || PLAYER.mediaId !== SPONSORBLOCK.id ||
            SPONSORBLOCK.segments.length === 0) {
        return;
    }

    var player = PLAYER;
    player.getTime(function (t) {
        if (player !== PLAYER || !CLIENT.leader || typeof t !== "number") {
            return;
        }

        var s = sponsorblockFind(t);
        if (!s) {
            return;
        }

        SPONSORBLOCK.skipped[s.uuid] = true;
        player.seekTo(s.end);

        /*
         * Report the new time straight away rather than at the next 5s leader
         * update, and with the target time rather than asking the player again
         * (it may not have finished seeking).
         */
        socket.emit("mediaUpdate", {
            id: player.mediaId,
            currentTime: s.end,
            paused: player.paused,
            type: player.mediaType
        });
        socket.emit("sponsorSkipped", {
            id: SPONSORBLOCK.id,
            uuid: s.uuid
        });
    });
}

setInterval(sponsorblockTick, 500);
