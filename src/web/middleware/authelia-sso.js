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
 * of CYTUBE_AUTHELIA_TRUSTED_PROXIES. In this deployment CyTube is unpublished (only
 * the reverse proxy can reach it) and the proxy strips client-supplied Remote-*
 * headers, so this is defence in depth. Empty trusted-proxies list = SSO disabled.
 */

import { setAuthCookie } from '../webserver';

const crypto = require('crypto');
const ipaddr = require('ipaddr.js');
const session = require('../../session');
const db = require('../../database');

const LOGGER = require('@calzoneman/jsli')('web/middleware/authelia-sso');

const STATIC_RESOURCE = /\..+$/;
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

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

// True if a valid, unexpired cookie already exists for this exact user.
function hasValidCookieFor(req, name) {
    const auth = req.signedCookies && req.signedCookies.auth;
    if (!auth) return false;
    const parts = auth.split(':');
    if (parts.length < 4) return false;
    const expiration = parseInt(parts[1], 10);
    return parts[0].toLowerCase() === name.toLowerCase()
        && Number.isFinite(expiration)
        && Date.now() < expiration;
}

export default function initialize(app, _session) {
    const trusted = parseCIDRs(process.env.CYTUBE_AUTHELIA_TRUSTED_PROXIES);
    if (trusted.length === 0) {
        return; // SSO disabled — never trust the header.
    }

    const userHeader = process.env.CYTUBE_AUTHELIA_USER_HEADER || 'Remote-User';
    const groupsHeader = process.env.CYTUBE_AUTHELIA_GROUPS_HEADER || 'Remote-Groups';
    const adminGroup = process.env.CYTUBE_AUTHELIA_ADMIN_GROUP || '';

    LOGGER.info('Authelia trusted-header SSO enabled (header %s, %d trusted range(s))',
        userHeader, trusted.length);

    app.use((req, res, next) => {
        if (STATIC_RESOURCE.test(req.path)) return next();

        const name = req.header(userHeader);
        if (!name) return next();

        const peer = req.socket && req.socket.remoteAddress;
        if (!peerInTrusted(peer, trusted)) return next();

        if (hasValidCookieFor(req, name)) return next();

        const email = req.header('Remote-Email') || '';
        const groups = (req.header(groupsHeader) || '')
            .split(',').map(s => s.trim()).filter(Boolean);
        const wantAdmin = !!adminGroup && groups.includes(adminGroup);

        establishSession(req, res, name, email, wantAdmin, next);
    });
}

function establishSession(req, res, name, email, wantAdmin, next) {
    db.users.getUser(name, (err, user) => {
        if (!err && user) {
            return finishLogin(req, res, user, wantAdmin, next);
        }
        // Not found — provision a shadow account with an unusable random password.
        const randomPw = crypto.randomBytes(24).toString('hex');
        db.users.register(name, randomPw, email, req.realIP || '', (regErr) => {
            // On success OR a race ("already taken"), re-fetch the account.
            db.users.getUser(name, (err2, user2) => {
                if (err2 || !user2) {
                    LOGGER.warn('SSO provisioning failed for %s: %s', name, regErr || err2);
                    return next();
                }
                LOGGER.info('Provisioned SSO account %s', name);
                finishLogin(req, res, user2, wantAdmin, next);
            });
        });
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
