/* Nocturne bridge: implements window.nocturne (NocturneAPI) on top of the local host. */
(function () {
  'use strict'
  var origin = location.origin
  var wsUrl = 'ws://' + location.host + '/ws'

  function rpc(method) {
    var args = Array.prototype.slice.call(arguments, 1)
    return fetch(origin + '/api/rpc/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(args)
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok || (j && j.error)) throw new Error((j && j.error) || r.statusText)
        return j.result
      })
    })
  }

  var listeners = {
    playback: new Set(),
    accounts: new Set(),
    lyricConfig: new Set(),
    lyricControl: new Set()
  }
  var ws = null
  var pending = []
  var retry = 0

  function connect() {
    try {
      ws = new WebSocket(wsUrl)
    } catch (e) {
      setTimeout(connect, 1000)
      return
    }
    ws.onopen = function () {
      retry = 0
      while (pending.length) ws.send(pending.shift())
    }
    ws.onmessage = function (ev) {
      var msg
      try {
        msg = JSON.parse(ev.data)
      } catch (e) {
        return
      }
      var set = listeners[msg.type]
      if (!set) return
      set.forEach(function (cb) {
        try {
          cb(msg.payload)
        } catch (err) {
          console.error(err)
        }
      })
    }
    ws.onclose = function () {
      retry = Math.min(retry + 1, 10)
      setTimeout(connect, 300 * retry)
    }
    ws.onerror = function () {
      try {
        ws.close()
      } catch (e) {}
    }
  }

  function send(type, payload) {
    var s = JSON.stringify({ type: type, payload: payload })
    if (ws && ws.readyState === 1) ws.send(s)
    else if (type !== 'playback') pending.push(s)
  }

  function subscribe(type, cb) {
    listeners[type].add(cb)
    return function () {
      listeners[type].delete(cb)
    }
  }

  window.nocturne = {
    windowControl: function (a) { return rpc('windowControl', a) },
    getAccounts: function () { return rpc('getAccounts') },
    openLoginWindow: function (p) { return rpc('openLoginWindow', p) },
    logout: function (p) { return rpc('logout', p) },
    onAccountsUpdated: function (cb) { return subscribe('accounts', cb) },
    search: function (q, m) { return rpc('search', q, m || 'merged') },
    getRecommendations: function (p, r) { return rpc('getRecommendations', p || null, !!r) },
    getRoamTracks: function (p, ex, lim) { return rpc('getRoamTracks', p || 'netease', ex || [], lim || 9) },
    resolvePlayback: function (t) { return rpc('resolvePlayback', t) },
    getAlternativeCandidates: function (t) { return rpc('getAlternativeCandidates', t) },
    setManualOverride: function (uid, t) { return rpc('setManualOverride', uid, t) },
    getLyrics: function (t) { return rpc('getLyrics', t) },
    getPlaylists: function () { return rpc('getPlaylists') },
    getPlaylistDetail: function (id) { return rpc('getPlaylistDetail', id) },
    createMixedPlaylist: function (n, d) { return rpc('createMixedPlaylist', n, d || null) },
    renamePlaylist: function (id, n) { return rpc('renamePlaylist', id, n) },
    deletePlaylist: function (id) { return rpc('deletePlaylist', id) },
    addTrackToPlaylist: function (id, t) { return rpc('addTrackToPlaylist', id, t) },
    removeTrackFromPlaylist: function (id, t) { return rpc('removeTrackFromPlaylist', id, t) },
    toggleLike: function (t, liked) { return rpc('toggleLike', t, liked) },
    getLikedUids: function () { return rpc('getLikedUids') },
    getDesktopLyricConfig: function () { return rpc('getDesktopLyricConfig') },
    updateDesktopLyricConfig: function (p) { return rpc('updateDesktopLyricConfig', p) },
    setLyricWindowMouseIgnore: function (b) { return rpc('setLyricWindowMouseIgnore', b) },
    broadcastPlaybackState: function (s) { send('playback', s) },
    onPlaybackState: function (cb) { return subscribe('playback', cb) },
    onDesktopLyricConfig: function (cb) { return subscribe('lyricConfig', cb) },
    sendLyricControl: function (a) { send('lyricControl', a) },
    onLyricControl: function (cb) { return subscribe('lyricControl', cb) }
  }

  connect()
})()
