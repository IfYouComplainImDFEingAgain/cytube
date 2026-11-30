window.Player = class Player
    constructor: (data) ->
        if not (this instanceof Player)
            return new Player(data)

        @setMediaProperties(data)
        @paused = false

    load: (data) ->
        @setMediaProperties(data)

    setMediaProperties: (data) ->
        @mediaId = data.id
        @mediaType = data.type
        @mediaLength = data.seconds
        @playbackRate = data.playbackRate or 1

    play: ->
        @paused = false

    pause: ->
        @paused = true

    seekTo: (time) ->

    setVolume: (volume) ->

    # Only players that can change speed override this; the rest stay at 1x,
    # which is what the server enforces for their media types.
    setPlaybackRate: (rate) ->

    getTime: (cb) ->
        cb(0)

    isPaused: (cb) ->
        cb(@paused)

    getVolume: (cb) ->
        cb(VOLUME)

    destroy: ->
