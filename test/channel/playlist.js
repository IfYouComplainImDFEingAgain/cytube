const PlaylistModule = require('../../lib/channel/playlist');
const Media = require('../../lib/media');
const assert = require('assert');
const Config = require('../../lib/config');

describe('PlaylistModule', () => {
    describe('#handleClean', () => {
        let fakeChannel = {
            uniqueName: 'testChannel',
            logger: {
                log() {

                }
            },
            broadcastToRoom() {
            },
            broadcastAll() {
            },
            modules: {
                permissions: {
                    canDeleteVideo() {
                        return true;
                    }
                }
            }
        };
        let fakeUser = {
            getName() {
                return 'testUser';
            },
            socket: {
                emit() {
                }
            }
        };
        let playlistModule = new PlaylistModule(fakeChannel);

        it('rejects invalid regexes', () => {
            let sentError = false;

            fakeUser.socket.emit = (event, payload) => {
                assert.strictEqual(event, 'errorMsg');
                assert.deepStrictEqual(payload, {
                    msg: "Invalid target: -i * -m"
                });
                sentError = true;
            };

            playlistModule.handleClean(fakeUser, "/clean -i * -m", {});

            assert(sentError, 'Expected error due to invalid regex');
        });
    });

    describe('leader playback rate', () => {
        let broadcasts;
        let playlistModule;
        let leader;

        function setUp(type) {
            broadcasts = [];
            const fakeChannel = {
                uniqueName: 'testChannel',
                users: [],
                logger: { log() {} },
                broadcastAll(event, payload) {
                    broadcasts.push({ event, payload });
                },
                modules: {}
            };
            leader = { getName() { return 'leader'; } };
            playlistModule = new PlaylistModule(fakeChannel);
            playlistModule.leader = leader;
            playlistModule.current = {
                media: new Media('abcdefghijk', 'Test', 600, type)
            };
        }

        function update(data) {
            playlistModule.handleUpdate(leader, Object.assign({
                id: 'abcdefghijk',
                currentTime: 30,
                paused: false
            }, data));
        }

        it('relays an allowed rate from the leader', () => {
            setUp('yt');
            update({ playbackRate: 2 });
            assert.strictEqual(playlistModule.current.media.playbackRate, 2);
            assert.strictEqual(broadcasts[0].event, 'mediaUpdate');
            assert.strictEqual(broadcasts[0].payload.playbackRate, 2);
        });

        it('falls back to 1x for a rate outside the list', () => {
            setUp('yt');
            update({ playbackRate: 16 });
            assert.strictEqual(playlistModule.current.media.playbackRate, 1);
            update({ playbackRate: 1.3 });
            assert.strictEqual(playlistModule.current.media.playbackRate, 1);
        });

        it('falls back to 1x when the leader sends no rate', () => {
            setUp('yt');
            update({ playbackRate: 2 });
            update({});
            assert.strictEqual(playlistModule.current.media.playbackRate, 1);
        });

        it('keeps non-YouTube media at 1x', () => {
            setUp('vi');
            update({ playbackRate: 2 });
            assert.strictEqual(playlistModule.current.media.playbackRate, 1);
        });

        it('ignores updates from anyone but the leader', () => {
            setUp('yt');
            playlistModule.handleUpdate({}, {
                id: 'abcdefghijk',
                currentTime: 30,
                playbackRate: 2
            });
            assert.strictEqual(playlistModule.current.media.playbackRate, 1);
        });

        it('resets to 1x when the server takes the clock back', () => {
            setUp('yt');
            update({ playbackRate: 2 });
            playlistModule.leader = null;
            playlistModule.current.media.seconds = 0; // keep the timer off
            playlistModule.resumeAutolead();
            assert.strictEqual(playlistModule.current.media.playbackRate, 1);
        });

        it('resets to 1x on a new video', () => {
            const media = new Media('abcdefghijk', 'Test', 600, 'yt');
            media.playbackRate = 2;
            media.reset();
            assert.strictEqual(media.getFullUpdate().playbackRate, 1);
        });
    });
});
