import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  AccountStatus,
  DesktopLyricConfig,
  LyricControlAction,
  LyricPayload,
  NocturneAPI,
  PlaybackSyncState,
  PlatformId,
  ResolvedPlayback,
  UnifiedPlaylist,
  UnifiedTrack
} from '../shared/types'

const nocturneApi: NocturneAPI = {
  windowControl(action: 'minimize' | 'maximize' | 'close'): Promise<void> {
    return ipcRenderer.invoke('window:control', action)
  },

  getAccounts(): Promise<Record<PlatformId, AccountStatus>> {
    return ipcRenderer.invoke('auth:getAccounts')
  },

  openLoginWindow(platform: PlatformId): Promise<AccountStatus> {
    return ipcRenderer.invoke('auth:openLoginWindow', platform)
  },

  logout(platform: PlatformId): Promise<void> {
    return ipcRenderer.invoke('auth:logout', platform)
  },

  onAccountsUpdated(cb: (accounts: Record<PlatformId, AccountStatus>) => void): () => void {
    const handler = (_event: IpcRendererEvent, accounts: Record<PlatformId, AccountStatus>): void => {
      cb(accounts)
    }
    ipcRenderer.on('auth:accountsUpdated', handler)
    return () => {
      ipcRenderer.removeListener('auth:accountsUpdated', handler)
    }
  },

  search(
    query: string,
    mode?: 'merged' | PlatformId
  ): Promise<{
    merged: UnifiedTrack[]
    netease: UnifiedTrack[]
    qqmusic: UnifiedTrack[]
  }> {
    return ipcRenderer.invoke('music:search', query, mode)
  },

  getFeaturedMoodTracks(): Promise<{
    title: string
    subtitle: string
    tracks: UnifiedTrack[]
  }> {
    return ipcRenderer.invoke('music:getFeaturedMoodTracks')
  },

  resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback> {
    return ipcRenderer.invoke('music:resolvePlayback', track)
  },

  getAlternativeCandidates(track: UnifiedTrack): Promise<UnifiedTrack[]> {
    return ipcRenderer.invoke('music:getAlternativeCandidates', track)
  },

  setManualOverride(trackUid: string, targetTrack: UnifiedTrack | null): Promise<void> {
    return ipcRenderer.invoke('music:setManualOverride', trackUid, targetTrack)
  },

  getLyrics(track: UnifiedTrack): Promise<LyricPayload> {
    return ipcRenderer.invoke('music:getLyrics', track)
  },

  getPlaylists(): Promise<UnifiedPlaylist[]> {
    return ipcRenderer.invoke('playlist:getPlaylists')
  },

  getPlaylistDetail(playlistId: string): Promise<{
    playlist: UnifiedPlaylist
    tracks: UnifiedTrack[]
  }> {
    return ipcRenderer.invoke('playlist:getPlaylistDetail', playlistId)
  },

  createMixedPlaylist(name: string, description?: string): Promise<UnifiedPlaylist> {
    return ipcRenderer.invoke('playlist:createMixedPlaylist', name, description)
  },

  renamePlaylist(playlistId: string, newName: string): Promise<void> {
    return ipcRenderer.invoke('playlist:renamePlaylist', playlistId, newName)
  },

  deletePlaylist(playlistId: string): Promise<void> {
    return ipcRenderer.invoke('playlist:deletePlaylist', playlistId)
  },

  addTrackToPlaylist(
    playlistId: string,
    track: UnifiedTrack
  ): Promise<{ syncedRemote: boolean; savedLocalMix: boolean; message: string }> {
    return ipcRenderer.invoke('playlist:addTrackToPlaylist', playlistId, track)
  },

  removeTrackFromPlaylist(
    playlistId: string,
    track: UnifiedTrack
  ): Promise<{ syncedRemote: boolean; message: string }> {
    return ipcRenderer.invoke('playlist:removeTrackFromPlaylist', playlistId, track)
  },

  toggleLike(
    track: UnifiedTrack,
    liked: boolean
  ): Promise<{ syncedRemote: boolean; likedUids: string[]; message: string }> {
    return ipcRenderer.invoke('playlist:toggleLike', track, liked)
  },

  getLikedUids(): Promise<string[]> {
    return ipcRenderer.invoke('playlist:getLikedUids')
  },

  getDesktopLyricConfig(): Promise<DesktopLyricConfig> {
    return ipcRenderer.invoke('lyric:getConfig')
  },

  updateDesktopLyricConfig(patch: Partial<DesktopLyricConfig>): Promise<DesktopLyricConfig> {
    return ipcRenderer.invoke('lyric:updateConfig', patch)
  },

  setLyricWindowMouseIgnore(ignore: boolean): Promise<void> {
    return ipcRenderer.invoke('lyric:setMouseIgnore', ignore)
  },

  broadcastPlaybackState(state: PlaybackSyncState): void {
    ipcRenderer.send('playback:broadcast', state)
  },

  onPlaybackState(cb: (state: PlaybackSyncState) => void): () => void {
    const handler = (_event: IpcRendererEvent, state: PlaybackSyncState): void => {
      cb(state)
    }
    ipcRenderer.on('playback:state', handler)
    return () => {
      ipcRenderer.removeListener('playback:state', handler)
    }
  },

  onDesktopLyricConfig(cb: (cfg: DesktopLyricConfig) => void): () => void {
    const handler = (_event: IpcRendererEvent, cfg: DesktopLyricConfig): void => {
      cb(cfg)
    }
    ipcRenderer.on('lyric:configUpdated', handler)
    return () => {
      ipcRenderer.removeListener('lyric:configUpdated', handler)
    }
  },

  sendLyricControl(action: LyricControlAction): void {
    ipcRenderer.send('lyric:control', action)
  },

  onLyricControl(cb: (action: LyricControlAction) => void): () => void {
    const handler = (_event: IpcRendererEvent, action: LyricControlAction): void => {
      cb(action)
    }
    ipcRenderer.on('lyric:control', handler)
    return () => {
      ipcRenderer.removeListener('lyric:control', handler)
    }
  }
}

contextBridge.exposeInMainWorld('nocturne', nocturneApi)
