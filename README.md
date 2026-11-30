CyTube
======

CyTube is a project I started in early 2013 as a hobby project to build my own
clone of synchtube.com (which shut down in March 2013).

The basic concept is that users register channels where connected viewers can
watch videos from different video hosts (e.g., YouTube, Twitch) and the playback
is synchronized for all the viewers in the channel.

Each channel has a playlist where users can queue up videos to play, as well as
an integrated chatroom for discussion.

The official server is located at https://cytu.be, but there are other public
servers hosted for various communities.

## About this fork

This is a fork of [calzoneman/sync](https://github.com/calzoneman/sync) (CyTube
3.0) with the changes below. Please report problems with them here, not to the
upstream project.

### SponsorBlock

Skips sponsor and similar segments in YouTube items, using data from
[SponsorBlock](https://sponsor.ajay.app). It is off by default. Turn it on with
the `sponsorblock` block in `config.yaml` (see `config.template.yaml`); each
channel can then switch it off and pick categories under Channel Settings.

With no leader the server skips; with a leader, the leader's player does. The
server fetches segments from the SponsorBlock API, which therefore sees the
server's IP address and (by hash prefix) which videos are being played.

### Playback speed

A leader on a YouTube item can change the speed from the YouTube player menu
(0.25x–2x) and synced viewers follow it. Other media types always play at 1x,
and the speed resets to 1x when the leader is removed.

### Raw file / custom media host whitelist

Raw files (`ffmpeg.enabled`) and custom JSON manifests make the server fetch a
user-supplied URL, which exposes the server's IP to whoever runs that host.
They are now restricted to a list of hosts:

| Variable | Meaning |
| --- | --- |
| `CYTUBE_RAWFILE_ALLOWED_HOSTS` | Comma-separated exact hostnames. **Unset or empty disables raw files and custom media entirely.** |

Links must be plain `https://<host>/<path>`: no port, no login, no backslash.
This applies to every redirect hop and to every source, text track and
thumbnail in a manifest. ffprobe is limited to HTTPS and to the mov, matroska,
ogg, flv and mp3 demuxers, so an allowed host cannot point it somewhere else
(for example through an HLS playlist).

### Trusted-header SSO (Authelia or any forward-auth proxy)

When a trusted reverse proxy asserts a user, CyTube signs them in, creating the
account on first visit. Off unless `CYTUBE_AUTHELIA_TRUSTED_PROXIES` is set.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CYTUBE_AUTHELIA_TRUSTED_PROXIES` | *(empty: SSO off)* | Comma-separated CIDRs. The headers are trusted only when the direct TCP peer is in one of them. |
| `CYTUBE_AUTHELIA_USER_HEADER` | `Remote-User` | Header carrying the username. |
| `CYTUBE_AUTHELIA_GROUPS_HEADER` | `Remote-Groups` | Comma-separated groups header. |
| `CYTUBE_AUTHELIA_ADMIN_GROUP` | *(empty)* | Members of this group are promoted to site admin (rank 255). Never demoted automatically. |
| `CYTUBE_AUTHELIA_ADOPT_EXISTING` | `false` | One-time migration switch, see below. |

The email for new accounts is taken from `Remote-Email`.

Requirements. If these aren't met, anyone can sign in as anyone:

- CyTube must be reachable **only** through the proxy.
- The proxy must **strip** any client-supplied `Remote-*` headers before
  setting its own.
- Usernames from the proxy must be valid CyTube names (1–20 characters:
  letters, digits, `-`, `_`). Other names cannot sign in.

SSO only signs into accounts it created itself. Those accounts have no usable
password. If a local (password) account already has the same name, SSO
refuses it and logs a warning, so a name cannot be pre-registered locally and
then taken over. A password reset by email turns an SSO account into a normal
local one, and SSO stops using it.

Accounts that SSO created before this check existed are not marked. To migrate
them, start once with `CYTUBE_AUTHELIA_ADOPT_EXISTING=true`. Each existing
account is claimed the next time its owner signs in, which also logs out its
existing sessions and disables its password. Only do this if nobody could have
registered locally, and unset the variable afterwards.

### Static asset versioning

Local scripts and stylesheets are served as `?v=<hash>`, where the hash covers
the contents of `www/js` and `www/css` and is computed at startup. After a
deploy, browsers and CDNs fetch the new files instead of serving cached ones
for up to a week.

## Installation

The installation guide for server administrators is located [on the
wiki](https://github.com/calzoneman/sync/wiki/CyTube-3.0-Installation-Guide).

## Contact

**Please check if the
[FAQ](https://github.com/calzoneman/sync/wiki/Frequently-Asked-Questions)
answers your question already.**

For bug reports and feature requests, please open a GitHub issue.  To report a
security vulnerability, or to discuss an issue with https://cytu.be itself
(unrelated to the code), please send me an email: cyzon@cytu.be

Please be courteous and search through [the open and closed
issues](https://github.com/calzoneman/sync/issues?utf8=%E2%9C%93&q=is%3Aissue)
for your request before submitting a new one.

General help with the software and the website is also available on the IRC
channel at [irc.esper.net#cytube](http://webchat.esper.net/?channels=cytube)
during US daytime hours.

## License

Original source code in this repository is provided under the MIT license
(see the LICENSE file for the full text).

Bundled source code, such as third-party CSS and JavaScript libraries, are
provided under their respective licenses.
