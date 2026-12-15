import { BrowserWindow, ipcMain } from 'electron'
import type {
  AccountStatus,
  DesktopLyricConfig,
  LyricControlAction,
  PlaybackSyncState,
  PlatformId,
  UnifiedPlaylist,
  UnifiedTrack
} from '../../shared/types'
import type { SessionManager } from '../auth/sessionManager'
import type { MusicAggregator } from '../providers/aggregator'
import type { LocalStore } from '../storage/localStore'
import { applyLyricWindowConfig, setLyricMouseIgnore } from '../windows/lyricWin'

export interface RegisterIpcDeps {
  aggregator: MusicAggregator
  localStore: LocalStore
  sessionManager: SessionManager
  getMainWin: () => BrowserWindow | null
  getLyricWin: () => BrowserWindow | null
  onLyricConfigChanged?: (cfg: DesktopLyricConfig) => void
}

export interface RegisteredIpcController {
  broadcastDesktopLyricConfig: (cfg: DesktopLyricConfig) => void
  refreshAndBroadcastAccounts: () => Promise<Record<PlatformId, AccountStatus>>
}

function platformName(platform: PlatformId): string {
  return platform === 'netease' ? '网易云音乐' : 'QQ 音乐'
}

function normalizeCompareText(input: string): string {
  return input
    .toLowerCase()
    .replace(/[\s\-_()（）【】[\]·.,，。!！?？'"“”‘’/\\]+/g, '')
    .trim()
}

function parseRemotePlaylistId(
  playlistId: string
): { platform: PlatformId; remoteId: string } | null {
  if (playlistId.startsWith('netease:')) {
    const remoteId = playlistId.slice('netease:'.length).trim()
    return remoteId ? { platform: 'netease', remoteId } : null
  }
  if (playlistId.startsWith('qqmusic:')) {
    const remoteId = playlistId.slice('qqmusic:'.length).trim()
    return remoteId ? { platform: 'qqmusic', remoteId } : null
  }
  return null
}

function isFavoritePlaylistCandidate(p: UnifiedPlaylist, index: number): boolean {
  if (p.isFavoriteList) return true
  const name = p.name || ''
  if (name.includes('我喜欢') || name.includes('喜欢的音乐')) return true
  return index === 0 && (p.editable === false || name.includes('喜欢'))
}

export function registerIpc(deps: RegisterIpcDeps): RegisteredIpcController {
  const {
    aggregator,
    localStore,
    sessionManager,
    getMainWin,
    getLyricWin,
    onLyricConfigChanged
  } = deps

  const remotePlaylistCache = new Map<string, UnifiedPlaylist>()
  const favoriteRemotePlaylistByPlatform = new Map<PlatformId, UnifiedPlaylist>()
  let accountCache: Record<PlatformId, AccountStatus> = {
    netease: { platform: 'netease', loggedIn: false },
    qqmusic: { platform: 'qqmusic', loggedIn: false }
  }
  let latestPlaybackState: PlaybackSyncState | null = null

  const sendToWindow = (win: BrowserWindow | null, channel: string, payload: unknown): void => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }

  const broadcastDesktopLyricConfig = (cfg: DesktopLyricConfig): void => {
    applyLyricWindowConfig(cfg)
    sendToWindow(getMainWin(), 'lyric:configUpdated', cfg)
    sendToWindow(getLyricWin(), 'lyric:configUpdated', cfg)
    if (cfg.visible && latestPlaybackState) {
      sendToWindow(getLyricWin(), 'playback:state', latestPlaybackState)
    }
    onLyricConfigChanged?.(cfg)
  }

  const decorateTracksLiked = (tracks: UnifiedTrack[]): UnifiedTrack[] => {
    const likedSet = new Set(localStore.getLikedUids())
    return tracks.map((track) => ({
      ...track,
      liked: Boolean(track.liked || likedSet.has(track.uid))
    }))
  }

  const syncAccountPriority = (accounts: Record<PlatformId, AccountStatus>): void => {
    const ne = accounts.netease
    const qq = accounts.qqmusic
    if (ne.loggedIn && !qq.loggedIn) {
      localStore.setAccountPriority('netease')
    } else if (qq.loggedIn && !ne.loggedIn) {
      localStore.setAccountPriority('qqmusic')
    } else if (ne.loggedIn && qq.loggedIn) {
      const neVip = Boolean(ne.vipType && ne.vipType !== 'none' && ne.vipType !== '0')
      const qqVip = Boolean(qq.vipType && qq.vipType !== 'none' && qq.vipType !== '0')
      if (neVip && !qqVip) {
        localStore.setAccountPriority('netease')
      } else if (qqVip && !neVip) {
        localStore.setAccountPriority('qqmusic')
      }
    }
  }

  const fetchPlatformStatusSafe = async (platform: PlatformId): Promise<AccountStatus> => {
    try {
      const status = await aggregator.getAccountStatus(platform)
      return {
        ...status,
        platform
      }
    } catch {
      return {
        platform,
        loggedIn: false
      }
    }
  }

  const fetchAllAccounts = async (): Promise<Record<PlatformId, AccountStatus>> => {
    const [netease, qqmusic] = await Promise.all([
      fetchPlatformStatusSafe('netease'),
      fetchPlatformStatusSafe('qqmusic')
    ])
    accountCache = { netease, qqmusic }
    syncAccountPriority(accountCache)
    return accountCache
  }

  const refreshAndBroadcastAccounts = async (): Promise<Record<PlatformId, AccountStatus>> => {
    const accounts = await fetchAllAccounts()
    sendToWindow(getMainWin(), 'auth:accountsUpdated', accounts)
    return accounts
  }

  const normalizeRemotePlaylist = (
    raw: UnifiedPlaylist,
    platform: PlatformId,
    index: number
  ): UnifiedPlaylist => {
    const prefix = `${platform}:`
    const remoteId =
      raw.remoteId || (raw.id.startsWith(prefix) ? raw.id.slice(prefix.length) : raw.id)
    const canonicalId = `${platform}:${remoteId}`
    const extras = localStore.getHybridExtras(canonicalId)
    const isFav = isFavoritePlaylistCandidate(raw, index)

    const normalized: UnifiedPlaylist = {
      ...raw,
      id: canonicalId,
      kind: platform,
      platform,
      remoteId,
      isFavoriteList: isFav,
      editable: raw.editable ?? !isFav,
      coverUrl: raw.coverUrl || extras[0]?.coverUrl,
      trackCount: Math.max(0, (raw.trackCount || 0) + extras.length)
    }

    remotePlaylistCache.set(canonicalId, normalized)
    if (isFav) {
      favoriteRemotePlaylistByPlatform.set(platform, normalized)
    }
    return normalized
  }

  const fetchPlatformPlaylistsSafe = async (
    platform: PlatformId,
    status: AccountStatus
  ): Promise<UnifiedPlaylist[]> => {
    if (!status.loggedIn) return []
    try {
      const list = await aggregator.getUserPlaylists(platform, status.userId)
      if (!Array.isArray(list)) return []
      return list.map((item, idx) => normalizeRemotePlaylist(item, platform, idx))
    } catch {
      return []
    }
  }

  const buildLikedMergedPlaylistMeta = (
    overrideCount?: number,
    overrideCover?: string
  ): UnifiedPlaylist => {
    const localLiked = localStore.getLikedTracks()
    const neFav = favoriteRemotePlaylistByPlatform.get('netease')
    const qqFav = favoriteRemotePlaylistByPlatform.get('qqmusic')
    const estimatedCount =
      overrideCount ??
      localLiked.length + (neFav?.trackCount || 0) + (qqFav?.trackCount || 0)

    return {
      id: 'liked_merged',
      kind: 'liked_merged',
      name: '我喜欢的音乐 · 双源红心',
      description: '本地红心合集与双平台「我喜欢」前排曲目实时交汇',
      coverUrl: overrideCover || localLiked[0]?.coverUrl || neFav?.coverUrl || qqFav?.coverUrl,
      trackCount: estimatedCount,
      isFavoriteList: true,
      editable: false
    }
  }

  // --- Window Controls ---

  ipcMain.handle(
    'window:control',
    async (event, action: 'minimize' | 'maximize' | 'close'): Promise<void> => {
      const win = BrowserWindow.fromWebContents(event.sender) ?? getMainWin()
      if (!win || win.isDestroyed()) return
      switch (action) {
        case 'minimize':
          win.minimize()
          break
        case 'maximize':
          if (win.isMaximized()) {
            win.unmaximize()
          } else {
            win.maximize()
          }
          break
        case 'close':
          win.close()
          break
      }
    }
  )

  // --- Account & Official QR Session Handlers ---

  ipcMain.handle('auth:getAccounts', async (): Promise<Record<PlatformId, AccountStatus>> => {
    return fetchAllAccounts()
  })

  ipcMain.handle('auth:openLoginWindow', async (_event, platform: PlatformId): Promise<AccountStatus> => {
    const status = await sessionManager.openOfficialQrLogin(platform, getMainWin(), () =>
      fetchPlatformStatusSafe(platform)
    )
    await refreshAndBroadcastAccounts()
    return accountCache[platform] ?? status
  })

  ipcMain.handle('auth:logout', async (_event, platform: PlatformId): Promise<void> => {
    await sessionManager.logout(platform)
    favoriteRemotePlaylistByPlatform.delete(platform)
    for (const key of Array.from(remotePlaylistCache.keys())) {
      if (key.startsWith(`${platform}:`)) {
        remotePlaylistCache.delete(key)
      }
    }
    await refreshAndBroadcastAccounts()
  })

  // --- Search, Playback Resolution & Lyrics ---

  ipcMain.handle(
    'music:search',
    async (
      _event,
      query: string,
      mode?: 'merged' | PlatformId
    ): Promise<{
      merged: UnifiedTrack[]
      netease: UnifiedTrack[]
      qqmusic: UnifiedTrack[]
    }> => {
      const trimmed = (query || '').trim()
      if (!trimmed) {
        return { merged: [], netease: [], qqmusic: [] }
      }
      const res = await aggregator.search(trimmed, mode)
      return {
        merged: decorateTracksLiked(res.merged || []),
        netease: decorateTracksLiked(res.netease || []),
        qqmusic: decorateTracksLiked(res.qqmusic || [])
      }
    }
  )

  ipcMain.handle(
    'music:getFeaturedMoodTracks',
    async (): Promise<{
      title: string
      subtitle: string
      tracks: UnifiedTrack[]
    }> => {
      const res = await aggregator.getFeaturedMoodTracks()
      return {
        title: res.title,
        subtitle: res.subtitle,
        tracks: decorateTracksLiked(res.tracks || [])
      }
    }
  )

  ipcMain.handle('music:resolvePlayback', async (_event, track: UnifiedTrack) => {
    return aggregator.resolvePlayback(track)
  })

  ipcMain.handle(
    'music:getAlternativeCandidates',
    async (_event, track: UnifiedTrack): Promise<UnifiedTrack[]> => {
      const candidates = await aggregator.getAlternativeCandidates(track)
      return decorateTracksLiked(candidates || [])
    }
  )

  ipcMain.handle(
    'music:setManualOverride',
    async (_event, trackUid: string, targetTrack: UnifiedTrack | null): Promise<void> => {
      localStore.setManualOverride(trackUid, targetTrack)
    }
  )

  ipcMain.handle('music:getLyrics', async (_event, track: UnifiedTrack) => {
    return aggregator.getLyrics(track)
  })

  // --- Playlists & Bidirectional Sync ---

  ipcMain.handle('playlist:getPlaylists', async (): Promise<UnifiedPlaylist[]> => {
    const accounts = await fetchAllAccounts()
    const [neteasePlaylists, qqPlaylists] = await Promise.all([
      fetchPlatformPlaylistsSafe('netease', accounts.netease),
      fetchPlatformPlaylistsSafe('qqmusic', accounts.qqmusic)
    ])

    const mixedPlaylists = localStore.getMixedPlaylists()
    const likedMerged = buildLikedMergedPlaylistMeta()

    return [likedMerged, ...mixedPlaylists, ...neteasePlaylists, ...qqPlaylists]
  })

  ipcMain.handle(
    'playlist:getPlaylistDetail',
    async (
      _event,
      playlistId: string
    ): Promise<{
      playlist: UnifiedPlaylist
      tracks: UnifiedTrack[]
    }> => {
      if (playlistId === 'liked_merged') {
        const accounts = await fetchAllAccounts()
        const localLiked = localStore.getLikedTracks()

        const fetchFavoriteTopTracks = async (platform: PlatformId): Promise<UnifiedTrack[]> => {
          const status = accounts[platform]
          if (!status.loggedIn) return []

          let fav = favoriteRemotePlaylistByPlatform.get(platform)
          if (!fav) {
            const lists = await fetchPlatformPlaylistsSafe(platform, status)
            fav = favoriteRemotePlaylistByPlatform.get(platform) ?? lists[0]
          }
          if (!fav?.remoteId) return []

          try {
            const detail = await aggregator.getPlaylistTracks(platform, fav.remoteId)
            return (detail.tracks || []).slice(0, 80).map((t) => ({ ...t, liked: true }))
          } catch {
            return []
          }
        }

        const [neFavTracks, qqFavTracks] = await Promise.all([
          fetchFavoriteTopTracks('netease'),
          fetchFavoriteTopTracks('qqmusic')
        ])

        const seen = new Set<string>()
        const merged: UnifiedTrack[] = []
        for (const item of [...localLiked, ...neFavTracks, ...qqFavTracks]) {
          if (!item?.uid || seen.has(item.uid)) continue
          seen.add(item.uid)
          merged.push({ ...item, liked: true })
        }

        return {
          playlist: buildLikedMergedPlaylistMeta(merged.length, merged[0]?.coverUrl),
          tracks: merged
        }
      }

      if (playlistId.startsWith('mixed:')) {
        const entry = localStore.getMixedPlaylistEntry(playlistId)
        if (!entry) {
          return {
            playlist: {
              id: playlistId,
              kind: 'mixed',
              name: '未找到的混合歌单',
              trackCount: 0,
              editable: true
            },
            tracks: []
          }
        }
        return {
          playlist: entry.playlist,
          tracks: decorateTracksLiked(entry.tracks)
        }
      }

      const remoteInfo = parseRemotePlaylistId(playlistId)
      if (remoteInfo) {
        const { platform, remoteId } = remoteInfo
        let remoteTracks: UnifiedTrack[] = []
        let remoteMeta: Partial<UnifiedPlaylist> | undefined

        try {
          const detail = await aggregator.getPlaylistTracks(platform, remoteId)
          remoteTracks = detail.tracks || []
          remoteMeta = detail.playlist
        } catch {
          remoteTracks = []
        }

        const hybridExtras = localStore.getHybridExtras(playlistId)
        const seen = new Set<string>()
        const combinedTracks: UnifiedTrack[] = []

        for (const item of [...hybridExtras, ...remoteTracks]) {
          if (!item?.uid || seen.has(item.uid)) continue
          seen.add(item.uid)
          combinedTracks.push(item)
        }

        const cached = remotePlaylistCache.get(playlistId)
        const playlist: UnifiedPlaylist = {
          id: playlistId,
          kind: platform,
          platform,
          remoteId,
          name: remoteMeta?.name || cached?.name || `${platformName(platform)}歌单`,
          description: remoteMeta?.description ?? cached?.description,
          coverUrl:
            remoteMeta?.coverUrl || cached?.coverUrl || combinedTracks[0]?.coverUrl,
          trackCount: combinedTracks.length,
          isFavoriteList: remoteMeta?.isFavoriteList ?? cached?.isFavoriteList,
          editable: remoteMeta?.editable ?? cached?.editable ?? true
        }
        remotePlaylistCache.set(playlistId, playlist)

        return {
          playlist,
          tracks: decorateTracksLiked(combinedTracks)
        }
      }

      return {
        playlist: {
          id: playlistId,
          kind: 'curated',
          name: '未知歌单',
          trackCount: 0,
          editable: false
        },
        tracks: []
      }
    }
  )

  ipcMain.handle(
    'playlist:createMixedPlaylist',
    async (_event, name: string, description?: string): Promise<UnifiedPlaylist> => {
      return localStore.createMixedPlaylist(name, description)
    }
  )

  ipcMain.handle(
    'playlist:renamePlaylist',
    async (_event, playlistId: string, newName: string): Promise<void> => {
      const trimmed = (newName || '').trim()
      if (!trimmed) return

      if (playlistId.startsWith('mixed:')) {
        localStore.renameMixedPlaylist(playlistId, trimmed)
        return
      }

      const remoteInfo = parseRemotePlaylistId(playlistId)
      if (remoteInfo) {
        const ok = await aggregator.renameRemotePlaylist(
          remoteInfo.platform,
          remoteInfo.remoteId,
          trimmed
        )
        if (!ok) {
          throw new Error(`未能重命名${platformName(remoteInfo.platform)}远端歌单，请检查登录状态或编辑权限`)
        }
        const cached = remotePlaylistCache.get(playlistId)
        if (cached) {
          remotePlaylistCache.set(playlistId, { ...cached, name: trimmed })
        }
      }
    }
  )

  ipcMain.handle('playlist:deletePlaylist', async (_event, playlistId: string): Promise<void> => {
    if (playlistId.startsWith('mixed:')) {
      localStore.deleteMixedPlaylist(playlistId)
      return
    }
    throw new Error('为保护原平台账号资产，仅允许删除本地自建混合歌单')
  })

  const syncToggleLikeInternal = async (
    track: UnifiedTrack,
    liked: boolean
  ): Promise<{ syncedRemote: boolean; likedUids: string[]; message: string }> => {
    const likedUids = localStore.setTrackLiked(track, liked)
    let syncedRemote = false
    try {
      syncedRemote = await aggregator.syncLikeTrack(track.platform, track.id, liked, track.extraId)
    } catch {
      syncedRemote = false
    }

    const pName = platformName(track.platform)
    const message = liked
      ? syncedRemote
        ? `已点亮红心，并实时同步至${pName}「我喜欢」`
        : `已收入本地双源红心私藏（登录${pName}后可同步至手机端）`
      : syncedRemote
        ? `已取消红心，并同步从${pName}「我喜欢」移除`
        : '已从本地红心私藏移除'

    return { syncedRemote, likedUids, message }
  }

  ipcMain.handle(
    'playlist:addTrackToPlaylist',
    async (
      _event,
      playlistId: string,
      track: UnifiedTrack
    ): Promise<{ syncedRemote: boolean; savedLocalMix: boolean; message: string }> => {
      if (playlistId === 'liked_merged') {
        const res = await syncToggleLikeInternal(track, true)
        return {
          syncedRemote: res.syncedRemote,
          savedLocalMix: true,
          message: res.message
        }
      }

      if (playlistId.startsWith('mixed:')) {
        const added = localStore.addTrackToMixedPlaylist(playlistId, track)
        return {
          syncedRemote: false,
          savedLocalMix: true,
          message: added ? '已收入本地跨源混合歌单' : '该曲目已在当前混合歌单中'
        }
      }

      const remoteInfo = parseRemotePlaylistId(playlistId)
      if (remoteInfo) {
        const { platform: targetPlatform, remoteId } = remoteInfo
        const targetLabel = platformName(targetPlatform)

        // Case 1: Same platform native track -> direct remote sync
        if (track.platform === targetPlatform) {
          let synced = false
          try {
            synced = await aggregator.syncPlaylistTracks(
              targetPlatform,
              remoteId,
              'add',
              track.id,
              track.extraId
            )
          } catch {
            synced = false
          }

          if (synced) {
            return {
              syncedRemote: true,
              savedLocalMix: false,
              message: `已实时同步写入${targetLabel}手机端原歌单`
            }
          }

          // Fallback to local hybrid layer if remote write was rejected (e.g. non-editable or session expired)
          localStore.addHybridExtra(playlistId, track)
          return {
            syncedRemote: false,
            savedLocalMix: true,
            message: `${targetLabel}远端写入未生效，已安全保存在本地混装层（不丢歌）`
          }
        }

        // Case 2: Cross-platform track -> persist in local hybridExtras AND attempt remote counterpart sync
        localStore.addHybridExtra(playlistId, track)

        let counterpartId: string | undefined
        let counterpartExtraId: string | undefined

        if (track.matchedAlt && track.matchedAlt.platform === targetPlatform && track.matchedAlt.id) {
          counterpartId = track.matchedAlt.id
          counterpartExtraId = track.matchedAlt.extraId
        } else {
          try {
            const searchQuery = `${track.title} ${track.artists[0] ?? ''}`.trim()
            const searchRes = await aggregator.search(searchQuery, targetPlatform)
            const pool = searchRes[targetPlatform] || []
            const normTitle = normalizeCompareText(track.title)
            const normArtists = track.artists.map(normalizeCompareText).filter(Boolean)

            const matched = pool.find((cand) => {
              const candTitle = normalizeCompareText(cand.title)
              if (!candTitle || (candTitle !== normTitle && !candTitle.includes(normTitle) && !normTitle.includes(candTitle))) {
                return false
              }
              if (normArtists.length === 0) return true
              const candArtists = cand.artists.map(normalizeCompareText)
              return candArtists.some((ca) =>
                normArtists.some((na) => ca.includes(na) || na.includes(ca))
              )
            })

            if (matched) {
              counterpartId = matched.id
              counterpartExtraId = matched.extraId
            }
          } catch {
            // Keep silent; local hybrid persistence already succeeded
          }
        }

        let syncedCounterpart = false
        if (counterpartId) {
          try {
            syncedCounterpart = await aggregator.syncPlaylistTracks(
              targetPlatform,
              remoteId,
              'add',
              counterpartId,
              counterpartExtraId
            )
          } catch {
            syncedCounterpart = false
          }
        }

        return {
          syncedRemote: syncedCounterpart,
          savedLocalMix: true,
          message: syncedCounterpart
            ? `跨源曲目已本地无损混装，并同步在${targetLabel}原歌单写入同名曲目占位`
            : `跨源独有曲目已安全混装进当前${targetLabel}歌单（本地持久化合并展示）`
        }
      }

      return {
        syncedRemote: false,
        savedLocalMix: false,
        message: '目标歌单不支持添加曲目'
      }
    }
  )

  ipcMain.handle(
    'playlist:removeTrackFromPlaylist',
    async (
      _event,
      playlistId: string,
      track: UnifiedTrack
    ): Promise<{ syncedRemote: boolean; message: string }> => {
      if (playlistId === 'liked_merged') {
        const res = await syncToggleLikeInternal(track, false)
        return {
          syncedRemote: res.syncedRemote,
          message: res.message
        }
      }

      if (playlistId.startsWith('mixed:')) {
        const removed = localStore.removeTrackFromMixedPlaylist(playlistId, track.uid)
        return {
          syncedRemote: false,
          message: removed ? '已从本地混合歌单移除' : '曲目已不在该歌单中'
        }
      }

      const remoteInfo = parseRemotePlaylistId(playlistId)
      if (remoteInfo) {
        const { platform: targetPlatform, remoteId } = remoteInfo
        const targetLabel = platformName(targetPlatform)
        const removedHybrid = localStore.removeHybridExtra(playlistId, track.uid)

        if (track.platform === targetPlatform) {
          let synced = false
          try {
            synced = await aggregator.syncPlaylistTracks(
              targetPlatform,
              remoteId,
              'del',
              track.id,
              track.extraId
            )
          } catch {
            synced = false
          }

          return {
            syncedRemote: synced,
            message: synced
              ? `已实时从${targetLabel}手机端原歌单移除`
              : removedHybrid
                ? '已从本地混装层移除'
                : `未能从${targetLabel}远端移除，请确认拥有该歌单编辑权限`
          }
        }

        return {
          syncedRemote: false,
          message: removedHybrid ? '已移除跨平台混装曲目' : '该跨源曲目已不在当前混装层中'
        }
      }

      return {
        syncedRemote: false,
        message: '当前歌单不支持移除曲目'
      }
    }
  )

  ipcMain.handle(
    'playlist:toggleLike',
    async (
      _event,
      track: UnifiedTrack,
      liked: boolean
    ): Promise<{ syncedRemote: boolean; likedUids: string[]; message: string }> => {
      return syncToggleLikeInternal(track, liked)
    }
  )

  ipcMain.handle('playlist:getLikedUids', async (): Promise<string[]> => {
    return localStore.getLikedUids()
  })

  // --- Desktop Floating Lyric Config & High-Frequency Playback Forwarding ---

  ipcMain.handle('lyric:getConfig', async (): Promise<DesktopLyricConfig> => {
    return localStore.getDesktopLyricConfig()
  })

  ipcMain.handle(
    'lyric:updateConfig',
    async (_event, patch: Partial<DesktopLyricConfig>): Promise<DesktopLyricConfig> => {
      const updated = localStore.updateDesktopLyricConfig(patch)
      broadcastDesktopLyricConfig(updated)
      return updated
    }
  )

  ipcMain.handle('lyric:setMouseIgnore', async (_event, ignore: boolean): Promise<void> => {
    setLyricMouseIgnore(Boolean(ignore))
  })

  ipcMain.on('playback:broadcast', (_event, state: PlaybackSyncState) => {
    latestPlaybackState = state
    sendToWindow(getLyricWin(), 'playback:state', state)
  })

  ipcMain.on('lyric:control', (_event, action: LyricControlAction) => {
    if (action === 'unlock') {
      const unlocked = localStore.updateDesktopLyricConfig({ locked: false })
      broadcastDesktopLyricConfig(unlocked)
    }
    sendToWindow(getMainWin(), 'lyric:control', action)
  })

  return {
    broadcastDesktopLyricConfig,
    refreshAndBroadcastAccounts
  }
}
