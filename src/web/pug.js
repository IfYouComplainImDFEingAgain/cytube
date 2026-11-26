var pug = require("pug");
var fs = require("fs");
var path = require("path");
var crypto = require("crypto");
var Config = require("../config");
var templates = path.join(__dirname, "..", "..", "templates");
var www = path.join(__dirname, "..", "..", "www");

const cache = new Map();
const LOGGER = require('@calzoneman/jsli')('web/pug');

/**
 * Merges locals with globals for pug rendering
 */
function merge(locals, res) {
    var _locals = {
        siteTitle: Config.get("html-template.title"),
        siteDescription: Config.get("html-template.description"),
        csrfToken: typeof res.req.csrfToken === 'function' ? res.req.csrfToken() : '',
        baseUrl: getBaseUrl(res),
        channelPath: Config.get("channel-path"),
        assetVersion: getAssetVersion(),
    };
    if (typeof locals !== "object") {
        return _locals;
    }
    for (var key in locals) {
        _locals[key] = locals[key];
    }
    return _locals;
}

/*
 * Cache-buster appended to every local script/stylesheet URL as ?v=<hash>.
 * The static files go out with max-age=604800 and browsers/CDNs cache them on
 * that, so without a version in the URL a deploy that changes client JS keeps
 * serving the OLD copy for up to a week, mixed with the new page and server.
 * Hashing the contents (not the start time) keeps the URLs, and therefore the
 * caches, stable across restarts that change nothing.
 */
let assetVersion = null;

function hashDir(hash, dir) {
    fs.readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .forEach(entry => {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                hashDir(hash, full);
            } else if (entry.isFile()) {
                hash.update(path.relative(www, full));
                hash.update(fs.readFileSync(full));
            }
        });
}

function getAssetVersion() {
    if (assetVersion === null) {
        try {
            const hash = crypto.createHash("sha256");
            hashDir(hash, path.join(www, "js"));
            hashDir(hash, path.join(www, "css"));
            assetVersion = hash.digest("hex").substring(0, 12);
        } catch (error) {
            LOGGER.error("Failed to hash static assets, using start time: %s", error.message);
            assetVersion = String(Date.now());
        }
    }

    return assetVersion;
}

function getBaseUrl(res) {
    var req = res.req;
    return req.realProtocol + "://" + req.header("host");
}

/**
 * Renders and serves a pug template
 */
function sendPug(res, view, locals) {
    if (!locals) {
        locals = {};
    }
    locals.loggedIn = nvl(locals.loggedIn, res.locals.loggedIn);
    locals.loginName = nvl(locals.loginName, res.locals.loginName);
    locals.superadmin = nvl(locals.superadmin, res.locals.superadmin);

    let renderFn = cache.get(view);

    if (!renderFn || Config.get("debug")) {
        LOGGER.debug("Loading template %s", view);

        var file = path.join(templates, view + ".pug");
        renderFn = pug.compile(fs.readFileSync(file), {
            filename: file,
            pretty: !Config.get("http.minify")
        });

        cache.set(view, renderFn);
    }

    res.send(renderFn(merge(locals, res)));
}

function nvl(a, b) {
    if (typeof a === 'undefined') return b;
    return a;
}

function clearCache() {
    let removed = 0;

    for (const key of cache.keys()) {
        cache.delete(key);
        removed++;
    }

    LOGGER.info('Removed %d compiled templates from the cache', removed);
}

module.exports = {
    sendPug: sendPug,
    clearCache: clearCache
};
