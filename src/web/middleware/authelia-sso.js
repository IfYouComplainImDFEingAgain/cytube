/**
 * web/middleware/authelia-sso.js
 *
 * Trusted-header single sign-on for Authelia (or any forward-auth proxy). When a
 * request carries a Remote-User header asserted by a TRUSTED proxy, the matching
 * CyTube account is looked up (auto-provisioned on first sign-in with an unusable
 * random password) and a normal CyTube session cookie is minted. Because CyTube's
 * session is validated against the account row in the DB, that one cookie logs the
 * visitor into both the web app AND Socket.IO — no password, no second login form.
 *
 * SECURITY: the header is trusted ONLY when the request's immediate TCP peer is one
 * of CYTUBE_AUTHELIA_TRUSTED_PROXIES. That check is defence in depth, not a
 * substitute for deploying correctly: CyTube must only be reachable through the
 * proxy, and the proxy must strip client-supplied Remote-* headers. Empty
 * trusted-proxies list = SSO disabled.
 *
 * ACCOUNT LINKING: SSO only ever signs into accounts it created itself. Those carry
 * SSO_MARKER in the password column instead of a bcrypt hash, so password login to
 * them is impossible. A pre-existing local account with the same name is refused;
 * otherwise anyone able to register locally could squat a name before its SSO owner
 * first signs in, then share (and, via the admin group, escalate) that account.
 * The marker is followed by random bytes because session.js mixes account.password
 * into the session hash, so it must stay secret per account.
 *
 * CYTUBE_AUTHELIA_ADOPT_EXISTING=true lets SSO claim unmarked accounts (stamping
 * the marker, which also kills their password and sessions). Use it once to migrate
 * accounts provisioned before the marker existed, and only when nobody could have
 * registered locally, then unset it.
 *
 * A password reset by email replaces the marker with a real hash; the account is
 * then local and SSO stops linking to it.
 */

import { setAuthCookie } from '../webserver';

const crypto = require('crypto');
const ipaddr = require('ipaddr.js');
const session = require('../../session');
const db = require('../../database');

const LOGGER = require('@calzoneman/jsli')('web/middleware/authelia-sso');

const STATIC_RESOURCE = /\..+$/;
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
// Never a bcrypt hash prefix ($2a$/$2b$/$2y$), so bcrypt.compare can't match it.
const SSO_MARKER = '!sso$';
const refusedNames = new Set();

function isSsoAccount(user) {
    return typeof user.password === 'string' && user.password.startsWith(SSO_MARKER);
}

// 5 + 54 = 59 chars, within the 60-char password column.
function newSsoPassword() {
    return SSO_MARKER + crypto.randomBytes(27).toString('hex');
}

function stampSsoAccount(user, cb) {
    const pw = newSsoPassword();
    db.query('UPDATE `users` SET password=? WHERE name=?', [pw, user.name], (err) => {
        if (!err) user.password = pw;
        cb(err);
    });
}

function parseCIDRs(str) {
    return (str || '').split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .map(c => { try { return ipaddr.parseCIDR(c); } catch (e) { return null; } })
        .filter(Boolean);
}

function peerInTrusted(remoteAddress, cidrs) {
    if (!remoteAddress) return false;
    let ip;
    try { ip = ipaddr.process(remoteAddress); } catch (e) { return false; }
    return cidrs.some(cidr => {
        try { return ip.kind() === cidr[0].kind() && ip.match(cidr); }
        catch (e) { return false; }
    });
}

// Calls back true if the request already carries a session for this exact user
// that still verifies against the DB. Checking only name and expiry would leave
// a user stuck on a dead cookie (password reset, account re-stamped) until it
// expired: pages would show them logged in while Socket.IO rejected the session,
// and SSO would never re-mint it.
function hasValidSessionFor(req, name, cb) {
    const auth = req.signedCookies && req.signedCookies.auth;
    if (!auth || auth.split(':')[0].toLowerCase() !== name.toLowerCase()) {
        return cb(false);
    }
    session.verifySession(auth, (err, account) => {
        cb(!err && !!account && account.name.toLowerCase() === name.toLowerCase());
    });
}

export default function initialize(app, _session) {
    const trusted = parseCIDRs(process.env.CYTUBE_AUTHELIA_TRUSTED_PROXIES);
    if (trusted.length === 0) {
        return; // SSO disabled — never trust the header.
    }

    const userHeader = process.env.CYTUBE_AUTHELIA_USER_HEADER || 'Remote-User';
    const groupsHeader = process.env.CYTUBE_AUTHELIA_GROUPS_HEADER || 'Remote-Groups';
    const adminGroup = process.env.CYTUBE_AUTHELIA_ADMIN_GROUP || '';
    const adoptExisting = process.env.CYTUBE_AUTHELIA_ADOPT_EXISTING === 'true';
    if (adoptExisting) {
        LOGGER.warn('CYTUBE_AUTHELIA_ADOPT_EXISTING is on: SSO will claim existing ' +
            'local accounts by name. Unset it once accounts are migrated.');
    }

    LOGGER.info('Authelia trusted-header SSO enabled (header %s, %d trusted range(s))',
        userHeader, trusted.length);

    app.use((req, res, next) => {
        if (STATIC_RESOURCE.test(req.path)) return next();

        const name = req.header(userHeader);
        if (!name) return next();

        const peer = req.socket && req.socket.remoteAddress;
        if (!peerInTrusted(peer, trusted)) return next();

        hasValidSessionFor(req, name, (valid) => {
            if (valid) return next();

            const email = req.header('Remote-Email') || '';
            const groups = (req.header(groupsHeader) || '')
                .split(',').map(s => s.trim()).filter(Boolean);
            const wantAdmin = !!adminGroup && groups.includes(adminGroup);

            establishSession(req, res, name, email, wantAdmin, adoptExisting, next);
        });
    });
}

function establishSession(req, res, name, email, wantAdmin, adoptExisting, next) {
    db.users.getUser(name, (err, user) => {
        if (!err && user) {
            return linkExisting(req, res, user, wantAdmin, adoptExisting, next);
        }
        // Not found — provision a shadow account, then replace its bcrypt hash
        // with the SSO marker.
        const randomPw = crypto.randomBytes(24).toString('hex');
        db.users.register(name, randomPw, email, req.realIP || '', (regErr) => {
            db.users.getUser(name, (err2, user2) => {
                if (err2 || !user2) {
                    LOGGER.warn('SSO provisioning failed for %s: %s', name, regErr || err2);
                    return next();
                }
                if (regErr) {
                    // Lost a race: someone else created the name. Only link it if
                    // it is an SSO account (or adoption is on).
                    return linkExisting(req, res, user2, wantAdmin, adoptExisting, next);
                }
                stampSsoAccount(user2, (stampErr) => {
                    if (stampErr) {
                        LOGGER.error('Failed to mark SSO account %s: %s', name, stampErr);
                        return next();
                    }
                    LOGGER.info('Provisioned SSO account %s', name);
                    finishLogin(req, res, user2, wantAdmin, next);
                });
            });
        });
    });
}

function linkExisting(req, res, user, wantAdmin, adoptExisting, next) {
    if (isSsoAccount(user)) {
        return finishLogin(req, res, user, wantAdmin, next);
    }
    if (!adoptExisting) {
        // The header arrives on every request; warn once per name.
        const key = user.name.toLowerCase();
        if (!refusedNames.has(key)) {
            refusedNames.add(key);
            LOGGER.warn('SSO refused for %s: a local (non-SSO) account has that name',
                user.name);
        }
        return next();
    }
    stampSsoAccount(user, (err) => {
        if (err) {
            LOGGER.error('Failed to adopt account %s: %s', user.name, err);
            return next();
        }
        LOGGER.info('Adopted existing account %s for SSO', user.name);
        finishLogin(req, res, user, wantAdmin, next);
    });
}

function finishLogin(req, res, user, wantAdmin, next) {
    const proceed = () => {
        const expiration = new Date(Date.now() + SESSION_LIFETIME_MS);
        session.genSession(user, expiration, (err, auth) => {
            if (err) {
                LOGGER.error('genSession failed for %s: %s', user.name, err);
                return next();
            }
            setAuthCookie(req, res, expiration, auth);
            req.signedCookies.auth = auth; // let the current request see the session too
            next();
        });
    };

    // Promote to site admin if the admin group is asserted. Never auto-demote —
    // an operator may have set an intermediate global rank by hand.
    if (wantAdmin && user.global_rank < 255) {
        db.users.setGlobalRank(user.name, 255, (err) => {
            if (err) LOGGER.warn('admin promote failed for %s: %s', user.name, err);
            else user.global_rank = 255;
            proceed();
        });
    } else {
        proceed();
    }
}
