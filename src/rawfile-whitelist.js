// Raw-file / custom-manifest host whitelist. Called from
// ffmpeg.js testUrl (raw files, every redirect hop) and
// custom-media.js (custom manifest URL + every source/track/thumbnail URL).
//
// Both of those make the SERVER fetch a user-supplied URL, which hands the
// origin IP to whoever runs that host, and the media is then loaded by every
// viewer's browser from the same host. Restricting them to a short list of
// trusted hosts keeps both of those inside known operators.
//
// The URL must be the plain shape https://<host>/<path> with no port, no
// userinfo, no backslash and nothing outside printable ASCII. That rules out
// the parser-differential tricks (`https://evil\@allowed/`,
// `https://allowed?@evil/`) where Node's legacy url.parse and ffprobe's own
// URL parser would disagree about which host they're connecting to.
//
// CYTUBE_RAWFILE_ALLOWED_HOSTS is a comma-separated list of exact hostnames.
// Unset or empty = nothing is allowed (fail closed).

const HOSTS = new Set(
    (process.env.CYTUBE_RAWFILE_ALLOWED_HOSTS || '')
        .split(',')
        .map(h => h.trim().toLowerCase())
        .filter(Boolean)
);

const SHAPE = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:\/[\x21-\x5b\x5d-\x7e]*)?$/i;

function check(url) {
    if (HOSTS.size === 0) {
        return 'Raw file and custom media links are disabled on this server.';
    }

    const m = typeof url === 'string' ? SHAPE.exec(url) : null;
    if (!m) {
        return 'Links must be plain https://host/path URLs (no port, login or ' +
               'special characters).';
    }

    if (!HOSTS.has(m[1].toLowerCase())) {
        return `Raw files can only be added from: ${Array.from(HOSTS).join(', ')}`;
    }

    return null;
}

// Percent-encode spaces and anything outside printable ASCII in a raw-file
// link before it's checked, probed or stored. Some file hosts display share
// links with the filename unencoded, so pasted links carry literal spaces.
// Node would escape those for the HEAD request, but ffprobe sends them as-is
// and many web servers answer 400. A character encoded this way inside
// the HOST still fails check(), so this can't widen what's allowed.
function normalize(url) {
    if (typeof url !== 'string') return url;
    return url.replace(/[^\x21-\x7e]/gu, c => {
        try {
            return encodeURIComponent(c);
        } catch (e) {
            return c; // lone surrogate: left as-is, check() then rejects it
        }
    });
}

module.exports = { check, normalize };
