export type PlatformId = 'netease' | 'qqmusic'

export interface AccountStatus {
  platform: PlatformId
  loggedIn: boolean
  nickname?: string
  avatarUrl?: string
  userId?: string
  vipType?: string
  expiredWarning?: boolean
}

export interface AltPlatformMatch {
  platform: PlatformId
  id: string
  extraId?: string
  qualityTag?: string
  playable: boolean
  previewOnly?: boolean
}

export interface UnifiedTrack {
  uid: string // `${platform}:${id}`
  platform: PlatformId
  id: string // NetEase numeric id OR QQ Music songmid
  extraId?: string // QQ Music numeric songid or media_mid if needed
  title: string
  artists: string[]
  album: string
  coverUrl: string
  durationMs: number
  playable: boolean
  previewOnly?: boolean
  qualityTag?: string
  liked?: boolean
  matchedAlt?: AltPlatformMatch
}

export type FallbackReason =
  | 'grey_copyright'
  | 'vip_preview_30s'
  | 'higher_quality'
  | 'manual_override'

export interface ResolvedPlayback {
  url: string
  actualPlatform: PlatformId
  actualTrackId: string
  isFallback: boolean
  fallbackReason?: FallbackReason
  qualityLabel: string
  isPreview30s?: boolean
  matchedTrackTitle?: string
  matchedArtists?: string[]
  error?: string
}

export interface LyricWord {
  startMs: number
  durationMs: number
  text: string
}

export interface LyricLine {
  timeMs: number
  durationMs?: number
  text: string
  translation?: string
  words?: LyricWord[]
}

export interface LyricPayload {
  lines: LyricLine[]
  sourcePlatform: PlatformId
  borrowedFromOther: boolean
  hasWordTiming: boolean
}

export type PlaylistKind = 'mixed' | 'netease' | 'qqmusic' | 'liked_merged' | 'curated'

export interface UnifiedPlaylist {
  id: string
  kind: PlaylistKind
  platform?: PlatformId
  remoteId?: string
  name: string
  description?: string
  coverUrl?: string
  trackCount: number
  remoteCountConfirmed?: boolean
  isFavoriteList?: boolean
  editable?: boolean
}

export interface PlaybackSyncState {
  track: UnifiedTrack | null
  isPlaying: boolean
  currentTimeMs: number
  durationMs: number
  currentLine: LyricLine | null
  nextLine: LyricLine | null
  actualPlatform?: PlatformId
  isFallback?: boolean
  qualityLabel?: string
}

export interface DesktopLyricConfig {
  visible: boolean
  locked: boolean
  fontSize: number
  dualLine: boolean
  theme: 'moonlight' | 'champagne' | 'mist'
}

export type LyricControlAction = 'togglePlay' | 'prev' | 'next' | 'unlock'

export interface ImmersiveLyricsProps {
  open: boolean
  onClose: () => void
  track: UnifiedTrack | null
  resolved: ResolvedPlayback | null
  lyrics: LyricPayload | null
  currentTimeMs: number
  durationMs: number
  isPlaying: boolean
  onSeek: (timeMs: number) => void
  onTogglePlay: () => void
  onPrev: () => void
  onNext: () => void
  onOpenSourcePicker: (track: UnifiedTrack) => void
  onSearchArtist: (artist: string) => void
}

export interface RecommendationPayload {
  source: 'netease' | 'qqmusic' | 'none'
  daily: UnifiedTrack[]
  playlists: UnifiedPlaylist[]
  roam: UnifiedTrack[]
}

export interface NocturneAPI {
  windowControl(action: 'minimize' | 'maximize' | 'close'): Promise<void>

  getAccounts(): Promise<Record<PlatformId, AccountStatus>>
  openLoginWindow(platform: PlatformId): Promise<AccountStatus>
  logout(platform: PlatformId): Promise<void>
  onAccountsUpdated(cb: (accounts: Record<PlatformId, AccountStatus>) => void): () => void

  search(
    query: string,
    mode?: 'merged' | PlatformId
  ): Promise<{
    merged: UnifiedTrack[]
    netease: UnifiedTrack[]
    qqmusic: UnifiedTrack[]
  }>
  getRecommendations(platform?: PlatformId | null, refresh?: boolean): Promise<RecommendationPayload>
  getRoamTracks(platform: PlatformId, exclude?: string[], limit?: number): Promise<UnifiedTrack[]>

  resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback>
  getAlternativeCandidates(track: UnifiedTrack): Promise<UnifiedTrack[]>
  setManualOverride(trackUid: string, targetTrack: UnifiedTrack | null): Promise<void>
  getLyrics(track: UnifiedTrack): Promise<LyricPayload>

  getPlaylists(): Promise<UnifiedPlaylist[]>
  getPlaylistDetail(playlistId: string): Promise<{
    playlist: UnifiedPlaylist
    tracks: UnifiedTrack[]
  }>
  createMixedPlaylist(name: string, description?: string): Promise<UnifiedPlaylist>
  renamePlaylist(playlistId: string, newName: string): Promise<void>
  deletePlaylist(playlistId: string): Promise<void>
  addTrackToPlaylist(
    playlistId: string,
    track: UnifiedTrack
  ): Promise<{ syncedRemote: boolean; savedLocalMix: boolean; message: string }>
  removeTrackFromPlaylist(
    playlistId: string,
    track: UnifiedTrack
  ): Promise<{ syncedRemote: boolean; message: string }>
  toggleLike(
    track: UnifiedTrack,
    liked: boolean
  ): Promise<{ syncedRemote: boolean; likedUids: string[]; message: string }>
  getLikedUids(): Promise<string[]>

  getDesktopLyricConfig(): Promise<DesktopLyricConfig>
  updateDesktopLyricConfig(patch: Partial<DesktopLyricConfig>): Promise<DesktopLyricConfig>
  setLyricWindowMouseIgnore(ignore: boolean): Promise<void>
  broadcastPlaybackState(state: PlaybackSyncState): void
  onPlaybackState(cb: (state: PlaybackSyncState) => void): () => void
  onDesktopLyricConfig(cb: (cfg: DesktopLyricConfig) => void): () => void
  sendLyricControl(action: LyricControlAction): void
  onLyricControl(cb: (action: LyricControlAction) => void): () => void
}

declare global {
  interface Window {
    nocturne: NocturneAPI
  }
}
