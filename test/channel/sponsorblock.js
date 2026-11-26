const assert = require('assert');
const Config = require('../../lib/config');
const SponsorBlockModule = require('../../lib/channel/sponsorblock');
const PlaylistModule = require('../../lib/channel/playlist');
const OptionsModule = require('../../lib/channel/opts');

const { parseResponse, filterSegments, findSkip } = SponsorBlockModule;

function apiBody(videoID, segments) {
    return JSON.stringify([
        { videoID: 'otherVideo1', segments: [
            { segment: [1, 50], category: 'sponsor', actionType: 'skip', UUID: 'other' }
        ] },
        { videoID, segments }
    ]);
}

function seg(start, end, extra) {
    return Object.assign({
        segment: [start, end],
        category: 'sponsor',
        actionType: 'skip',
        UUID: `u${start}`,
        videoDuration: 600
    }, extra);
}

describe('SponsorBlockModule', () => {
    describe('parseResponse', () => {
        it('picks the requested video out of a hash-prefix response', () => {
            const out = parseResponse(apiBody('abcdefghijk', [seg(30, 60)]), 'abcdefghijk');
            assert.deepStrictEqual(out, [
                { uuid: 'u30', category: 'sponsor', start: 30, end: 60, videoDuration: 600 }
            ]);
        });

        it('returns nothing when the video is not in the response', () => {
            assert.deepStrictEqual(parseResponse(apiBody('x', [seg(1, 2)]), 'y'), []);
        });

        it('drops non-skip, unknown-category and malformed segments', () => {
            const out = parseResponse(apiBody('v', [
                seg(10, 20, { actionType: 'mute' }),
                seg(11, 20, { actionType: 'full' }),
                seg(12, 20, { category: 'poi_highlight' }),
                seg(13, 20, { category: '<script>' }),
                seg(14, 10),
                seg(-5, 10),
                { segment: ['a', 'b'], category: 'sponsor', actionType: 'skip', UUID: 'x' },
                { segment: [1, 2, 3], category: 'sponsor', actionType: 'skip', UUID: 'y' },
                seg(15, 20, { UUID: '' }),
                null,
                seg(40, 50, { category: 'intro' })
            ]), 'v');
            assert.deepStrictEqual(out.map(s => s.uuid), ['u40']);
        });

        it('strips UUIDs to alphanumerics and sorts by start', () => {
            const out = parseResponse(apiBody('v', [
                seg(90, 100, { UUID: 'b"><img>' }),
                seg(10, 20, { UUID: 'a-1' })
            ]), 'v');
            assert.deepStrictEqual(out.map(s => s.uuid), ['a1', 'bimg']);
        });

        it('throws on a non-JSON or non-array body', () => {
            assert.throws(() => parseResponse('<html>', 'v'));
            assert.throws(() => parseResponse('{"a":1}', 'v'));
        });
    });

    describe('filterSegments', () => {
        const segments = [
            { uuid: 'a', category: 'sponsor', start: 10, end: 20, videoDuration: 600 },
            { uuid: 'b', category: 'intro', start: 0, end: 5, videoDuration: 600 },
            { uuid: 'c', category: 'sponsor', start: 30, end: 40, videoDuration: 400 },
            { uuid: 'd', category: 'sponsor', start: 590, end: 700, videoDuration: 0 },
            { uuid: 'e', category: 'sponsor', start: 650, end: 700, videoDuration: 0 }
        ];

        it('keeps only the channel categories', () => {
            const out = filterSegments(segments, ['intro'], 600);
            assert.deepStrictEqual(out.map(s => s.uuid), ['b']);
        });

        it('drops segments recorded against a different cut of the video', () => {
            const out = filterSegments(segments, ['sponsor'], 600);
            assert(!out.some(s => s.uuid === 'c'));
            assert(out.some(s => s.uuid === 'a'));
        });

        it('clamps ends to the duration and drops segments past it', () => {
            const out = filterSegments(segments, ['sponsor'], 600);
            assert.strictEqual(out.find(s => s.uuid === 'd').end, 600);
            assert(!out.some(s => s.uuid === 'e'));
        });

        it('does not send videoDuration to clients', () => {
            const out = filterSegments(segments, ['sponsor'], 600);
            assert(out.every(s => !('videoDuration' in s)));
        });
    });

    describe('findSkip', () => {
        const segments = [
            { uuid: 'a', category: 'sponsor', start: 10, end: 20 },
            { uuid: 'b', category: 'sponsor', start: 30, end: 30.5 }
        ];

        it('finds the segment containing the playhead', () => {
            assert.strictEqual(findSkip(segments, 12, new Set()).uuid, 'a');
            assert.strictEqual(findSkip(segments, 10, new Set()).uuid, 'a');
        });

        it('ignores a playhead outside every segment (end is exclusive)', () => {
            assert.strictEqual(findSkip(segments, 9.9, new Set()), null);
            assert.strictEqual(findSkip(segments, 20, new Set()), null);
            assert.strictEqual(findSkip(segments, 25, new Set()), null);
        });

        it('skips each segment once', () => {
            assert.strictEqual(findSkip(segments, 12, new Set(['a'])), null);
        });

        it('does not seek for less than a second', () => {
            assert.strictEqual(findSkip(segments, 19.5, new Set()), null);
            assert.strictEqual(findSkip(segments, 30, new Set()), null);
        });
    });

    describe('module', () => {
        let opts;
        let broadcasts;
        let channel;
        let sb;
        let media;
        let leader;

        beforeEach(() => {
            Config.set('sponsorblock.enabled', true);
            opts = { sponsorblock: true, sponsorblock_categories: ['sponsor'] };
            broadcasts = [];
            leader = null;
            channel = {
                logger: { log() {} },
                users: [],
                broadcastAll(event, data) {
                    broadcasts.push({ event, data });
                },
                modules: {
                    options: { get: key => opts[key] },
                    playlist: { get leader() { return leader; } }
                }
            };
            sb = new SponsorBlockModule(channel);
            media = { id: 'vid12345678', type: 'yt', seconds: 600, currentTime: 0, paused: false };
            SponsorBlockModule._cache.set(media.id, {
                time: Date.now(),
                segments: [
                    { uuid: 'a', category: 'sponsor', start: 10, end: 20, videoDuration: 600 },
                    { uuid: 'b', category: 'intro', start: 0, end: 5, videoDuration: 600 }
                ]
            });
        });

        afterEach(() => {
            SponsorBlockModule._cache.clear();
            Config.set('sponsorblock.enabled', false);
        });

        function start() {
            return new Promise(resolve => {
                sb.onPreMediaChange(media, () => {
                    // the cached fetch resolves on a later microtask
                    setImmediate(resolve);
                });
            });
        }

        it('publishes the channel-filtered segments for a YouTube item', async () => {
            await start();
            const last = broadcasts.filter(b => b.event === 'sponsorSegments').pop();
            assert.strictEqual(last.data.id, media.id);
            assert.deepStrictEqual(last.data.segments.map(s => s.uuid), ['a']);
        });

        it('does nothing for non-YouTube media', async () => {
            media.type = 'vi';
            await start();
            media.currentTime = 12;
            assert.strictEqual(sb.skipTarget(media), null);
        });

        it('returns a skip target once per play and announces it', async () => {
            await start();
            media.currentTime = 12;
            const target = sb.skipTarget(media);
            assert.strictEqual(target.uuid, 'a');
            sb.markSkipped(target);
            assert.strictEqual(sb.skipTarget(media), null);
            const chat = broadcasts.filter(b => b.event === 'chatMsg');
            assert.strictEqual(chat.length, 1);
            assert.strictEqual(chat[0].data.msg, 'Skipped sponsor (00:10–00:20)');
        });

        it('re-arms segments when the media starts again', async () => {
            await start();
            media.currentTime = 12;
            sb.markSkipped(sb.skipTarget(media));
            await start();
            assert.strictEqual(sb.skipTarget(media).uuid, 'a');
        });

        it('does not skip when the channel has it turned off', async () => {
            opts.sponsorblock = false;
            await start();
            media.currentTime = 12;
            assert.strictEqual(sb.skipTarget(media), null);
            const last = broadcasts.filter(b => b.event === 'sponsorSegments').pop();
            assert.deepStrictEqual(last.data.segments, []);
        });

        it('does not skip when the server has it turned off', async () => {
            Config.set('sponsorblock.enabled', false);
            await start();
            media.currentTime = 12;
            assert.strictEqual(sb.skipTarget(media), null);
        });

        it('re-filters when the categories change', async () => {
            await start();
            opts.sponsorblock_categories = ['intro'];
            sb.onOptionsChanged();
            media.currentTime = 1;
            assert.strictEqual(sb.skipTarget(media).uuid, 'b');
        });

        it('accepts a leader skip report only from the leader, once, for a real segment', async () => {
            await start();
            const user = { getName: () => 'lead' };
            const other = { getName: () => 'other' };
            leader = user;

            sb.handleLeaderSkipped(other, { id: media.id, uuid: 'a' });
            sb.handleLeaderSkipped(user, { id: 'wrongvideo', uuid: 'a' });
            sb.handleLeaderSkipped(user, { id: media.id, uuid: 'b' }); // filtered out
            sb.handleLeaderSkipped(user, { id: media.id, uuid: 'nope' });
            sb.handleLeaderSkipped(user, null);
            assert.strictEqual(broadcasts.filter(b => b.event === 'chatMsg').length, 0);

            sb.handleLeaderSkipped(user, { id: media.id, uuid: 'a' });
            sb.handleLeaderSkipped(user, { id: media.id, uuid: 'a' });
            assert.strictEqual(broadcasts.filter(b => b.event === 'chatMsg').length, 1);

            // and the server won't skip it again if the leader is removed
            leader = null;
            media.currentTime = 12;
            assert.strictEqual(sb.skipTarget(media), null);
        });
    });

    describe('PlaylistModule._leadLoop integration', () => {
        function makePlaylist(sb, hasLeader) {
            const sent = [];
            const channel = {
                logger: { log() {} },
                users: [],
                broadcastAll(event, data) {
                    sent.push({ event, data: Object.assign({}, data) });
                },
                modules: { sponsorblock: sb }
            };
            const pl = new PlaylistModule(channel);
            const media = {
                id: 'vid', type: 'yt', seconds: 600, currentTime: 9.5, paused: false,
                getTimeUpdate() {
                    return { currentTime: this.currentTime, paused: this.paused };
                }
            };
            pl.current = { media };
            pl.leader = hasLeader ? {} : null;
            pl._counter = 1;
            pl._lastUpdate = Date.now() - 1000;
            return { pl, media, sent };
        }

        it('jumps past the segment and sends the update at once', () => {
            let marked = null;
            const sb = {
                skipTarget(media) {
                    return media.currentTime >= 10 ? { uuid: 'a', start: 10, end: 20 } : null;
                },
                markSkipped(s) {
                    marked = s;
                }
            };
            const { pl, media, sent } = makePlaylist(sb, false);
            pl._leadLoop();
            assert.strictEqual(media.currentTime, 20);
            assert.strictEqual(marked.uuid, 'a');
            const updates = sent.filter(s => s.event === 'mediaUpdate');
            assert.strictEqual(updates.length, 1);
            assert.strictEqual(updates[0].data.currentTime, 20);
        });

        it('leaves the clock alone while a leader is assigned', () => {
            const sb = {
                skipTarget() {
                    throw new Error('should not be asked');
                }
            };
            const { pl, media } = makePlaylist(sb, true);
            pl._leadLoop();
            assert(media.currentTime > 10 && media.currentTime < 11);
        });
    });

    describe('OptionsModule', () => {
        function makeOpts() {
            const emitted = [];
            let changed = 0;
            const channel = {
                name: 'test',
                logger: { log() {} },
                users: [],
                broadcastAll() {},
                modules: {
                    permissions: { canSetOptions: () => true },
                    sponsorblock: { onOptionsChanged() { changed++; } }
                }
            };
            const mod = new OptionsModule(channel);
            const user = {
                getName: () => 'mod',
                account: { effectiveRank: 2 },
                socket: { emit(event, data) { emitted.push({ event, data }); } }
            };
            return { mod, user, emitted, changed: () => changed };
        }

        it('parses a comma-separated category list', () => {
            const { mod, user, changed } = makeOpts();
            mod.handleSetOptions(user, { sponsorblock_categories: 'Sponsor, intro  outro,,' });
            assert.deepStrictEqual(mod.get('sponsorblock_categories'), ['sponsor', 'intro', 'outro']);
            assert.strictEqual(changed(), 1);
        });

        it('rejects unknown categories without changing the list', () => {
            const { mod, user, emitted, changed } = makeOpts();
            const before = mod.get('sponsorblock_categories');
            mod.handleSetOptions(user, { sponsorblock_categories: 'sponsor, poi_highlight' });
            assert.deepStrictEqual(mod.get('sponsorblock_categories'), before);
            assert(emitted.some(e => e.event === 'validationError'));
            assert.strictEqual(changed(), 0);
        });

        it('accepts an empty list (skip nothing)', () => {
            const { mod, user } = makeOpts();
            mod.handleSetOptions(user, { sponsorblock_categories: '' });
            assert.deepStrictEqual(mod.get('sponsorblock_categories'), []);
        });

        it('toggles and notifies the module', () => {
            const { mod, user, changed } = makeOpts();
            mod.handleSetOptions(user, { sponsorblock: 'yes' });
            assert.strictEqual(mod.get('sponsorblock'), true);
            assert.strictEqual(changed(), 1);
        });

        it('drops unknown categories from saved state on load', () => {
            const { mod } = makeOpts();
            mod.load({ opts: { sponsorblock_categories: ['sponsor', 'bogus'] } });
            assert.deepStrictEqual(mod.get('sponsorblock_categories'), ['sponsor']);
        });
    });
});
