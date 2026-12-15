import { app } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import type {
  DesktopLyricConfig,
  PlatformId,
  UnifiedPlaylist,
  UnifiedTrack
} from '../../shared/types'
import type { AggregatorStoreAdapter } from '../providers/aggregator'

export interface MixedPlaylistRecord {
  playlist: UnifiedPlaylist
  tracks: UnifiedTrack[]
}

export interface NocturneVaultSchema {
  version: number
  mixedPlaylists: MixedPlaylistRecord[]
  hybridExtras: Record<string, UnifiedTrack[]>
  manualOverrides: Record<string, UnifiedTrack>
  likedTracks: UnifiedTrack[]
  desktopLyric: DesktopLyricConfig
  accountPriority: PlatformId
}

const DEFAULT_DESKTOP_LYRIC_CONFIG: DesktopLyricConfig = {
  visible: false,
  locked: false,
  fontSize: 26,
  dualLine: true,
  theme: 'moonlight'
}

function createDefaultMixedPlaylists(): MixedPlaylistRecord[] {
  return [
    {
      playlist: {
        id: 'mixed:0300am-fog',
        kind: 'mixed',
        name: '凌晨三点的雾 // 03:00 AM',
        description: '跨源私藏 · 拒绝喧嚣与评论区',
        trackCount: 0,
        editable: true
      },
      tracks: []
    }
  ]
}

function createDefaultVault(): NocturneVaultSchema {
  return {
    version: 1,
    mixedPlaylists: createDefaultMixedPlaylists(),
    hybridExtras: {},
    manualOverrides: {},
    likedTracks: [],
    desktopLyric: { ...DEFAULT_DESKTOP_LYRIC_CONFIG },
    accountPriority: 'netease'
  }
}

export class LocalStore implements AggregatorStoreAdapter {
  private readonly filePath: string
  private data: NocturneVaultSchema

  constructor(customFilePath?: string) {
    this.filePath = customFilePath ?? path.join(app.getPath('userData'), 'nocturne-vault.json')
    this.data = this.loadFromDisk()
  }

  private loadFromDisk(): NocturneVaultSchema {
    const defaults = createDefaultVault()
    try {
      if (!fs.existsSync(this.filePath)) {
        this.atomicWrite(defaults)
        return defaults
      }

      const raw = fs.readFileSync(this.filePath, 'utf-8')
      if (!raw.trim()) {
        this.atomicWrite(defaults)
        return defaults
      }

      const parsed = JSON.parse(raw) as Partial<NocturneVaultSchema>

      const mixedPlaylists = Array.isArray(parsed.mixedPlaylists) && parsed.mixedPlaylists.length > 0
        ? parsed.mixedPlaylists.map((entry) => {
            const tracks = Array.isArray(entry?.tracks) ? entry.tracks : []
            const id =
              typeof entry?.playlist?.id === 'string' && entry.playlist.id.startsWith('mixed:')
                ? entry.playlist.id
                : `mixed:${entry?.playlist?.id || Date.now().toString(36)}`
            return {
              playlist: {
                id,
                kind: 'mixed' as const,
                name: entry?.playlist?.name || '未命名混合私藏',
                description: entry?.playlist?.description,
                coverUrl: tracks[0]?.coverUrl || entry?.playlist?.coverUrl,
                trackCount: tracks.length,
                editable: true
              },
              tracks
            }
          })
        : createDefaultMixedPlaylists()

      const desktopLyric: DesktopLyricConfig = {
        visible:
          typeof parsed.desktopLyric?.visible === 'boolean'
            ? parsed.desktopLyric.visible
            : DEFAULT_DESKTOP_LYRIC_CONFIG.visible,
        locked:
          typeof parsed.desktopLyric?.locked === 'boolean'
            ? parsed.desktopLyric.locked
            : DEFAULT_DESKTOP_LYRIC_CONFIG.locked,
        fontSize:
          typeof parsed.desktopLyric?.fontSize === 'number'
            ? Math.min(56, Math.max(14, parsed.desktopLyric.fontSize))
            : DEFAULT_DESKTOP_LYRIC_CONFIG.fontSize,
        dualLine:
          typeof parsed.desktopLyric?.dualLine === 'boolean'
            ? parsed.desktopLyric.dualLine
            : DEFAULT_DESKTOP_LYRIC_CONFIG.dualLine,
        theme:
          parsed.desktopLyric?.theme === 'moonlight' ||
          parsed.desktopLyric?.theme === 'champagne' ||
          parsed.desktopLyric?.theme === 'mist'
            ? parsed.desktopLyric.theme
            : DEFAULT_DESKTOP_LYRIC_CONFIG.theme
      }

      const accountPriority: PlatformId =
        parsed.accountPriority === 'qqmusic' || parsed.accountPriority === 'netease'
          ? parsed.accountPriority
          : 'netease'

      return {
        version: 1,
        mixedPlaylists,
        hybridExtras:
          parsed.hybridExtras && typeof parsed.hybridExtras === 'object' ? parsed.hybridExtras : {},
        manualOverrides:
          parsed.manualOverrides && typeof parsed.manualOverrides === 'object'
            ? parsed.manualOverrides
            : {},
        likedTracks: Array.isArray(parsed.likedTracks) ? parsed.likedTracks : [],
        desktopLyric,
        accountPriority
      }
    } catch {
      // Recover safely if vault JSON was corrupted; preserve backup of broken file
      try {
        if (fs.existsSync(this.filePath)) {
          fs.copyFileSync(this.filePath, `${this.filePath}.corrupt.${Date.now()}.bak`)
        }
      } catch {
        // Ignore backup failure
      }
      this.atomicWrite(defaults)
      return defaults
    }
  }

  private atomicWrite(payload: NocturneVaultSchema = this.data): void {
    const dir = path.dirname(this.filePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }

    const serialized = JSON.stringify(payload, null, 2)
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`

    try {
      fs.writeFileSync(tempPath, serialized, { encoding: 'utf-8', flag: 'w' })
      try {
        fs.renameSync(tempPath, this.filePath)
      } catch {
        // Windows fallback if antivirus or indexer momentarily holds file handle
        fs.writeFileSync(this.filePath, serialized, { encoding: 'utf-8', flag: 'w' })
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath)
        }
      }
    } catch {
      try {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath)
        }
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  // --- AggregatorStoreAdapter implementation ---

  getManualOverride(trackUid: string): UnifiedTrack | undefined {
    return this.data.manualOverrides[trackUid]
  }

  setManualOverride(trackUid: string, targetTrack: UnifiedTrack | null): void {
    if (!trackUid) return
    if (targetTrack === null) {
      delete this.data.manualOverrides[trackUid]
    } else {
      this.data.manualOverrides[trackUid] = targetTrack
    }
    this.atomicWrite()
  }

  getAccountPriority(): PlatformId {
    return this.data.accountPriority
  }

  setAccountPriority(platform: PlatformId): void {
    if (this.data.accountPriority !== platform) {
      this.data.accountPriority = platform
      this.atomicWrite()
    }
  }

  // --- Mixed Playlists ---

  getMixedPlaylists(): UnifiedPlaylist[] {
    return this.data.mixedPlaylists.map((entry) => ({
      ...entry.playlist,
      kind: 'mixed',
      trackCount: entry.tracks.length,
      coverUrl: entry.tracks[0]?.coverUrl || entry.playlist.coverUrl,
      editable: true
    }))
  }

  getMixedPlaylistEntry(playlistId: string): MixedPlaylistRecord | undefined {
    const found = this.data.mixedPlaylists.find((item) => item.playlist.id === playlistId)
    if (!found) return undefined
    return {
      playlist: {
        ...found.playlist,
        kind: 'mixed',
        trackCount: found.tracks.length,
        coverUrl: found.tracks[0]?.coverUrl || found.playlist.coverUrl,
        editable: true
      },
      tracks: [...found.tracks]
    }
  }

  createMixedPlaylist(name: string, description?: string): UnifiedPlaylist {
    const cleanName = name.trim() || '未命名夜曲歌单'
    const cleanDesc = description?.trim() || '跨源自由混装私藏'
    const id = `mixed:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    const playlist: UnifiedPlaylist = {
      id,
      kind: 'mixed',
      name: cleanName,
      description: cleanDesc,
      trackCount: 0,
      editable: true
    }
    this.data.mixedPlaylists.unshift({
      playlist,
      tracks: []
    })
    this.atomicWrite()
    return { ...playlist }
  }

  renameMixedPlaylist(playlistId: string, newName: string): boolean {
    const cleanName = newName.trim()
    if (!cleanName) return false
    const record = this.data.mixedPlaylists.find((item) => item.playlist.id === playlistId)
    if (!record) return false
    record.playlist.name = cleanName
    this.atomicWrite()
    return true
  }

  deleteMixedPlaylist(playlistId: string): boolean {
    const before = this.data.mixedPlaylists.length
    this.data.mixedPlaylists = this.data.mixedPlaylists.filter(
      (item) => item.playlist.id !== playlistId
    )
    if (this.data.mixedPlaylists.length !== before) {
      this.atomicWrite()
      return true
    }
    return false
  }

  addTrackToMixedPlaylist(playlistId: string, track: UnifiedTrack): boolean {
    const record = this.data.mixedPlaylists.find((item) => item.playlist.id === playlistId)
    if (!record) return false
    const exists = record.tracks.some((t) => t.uid === track.uid)
    if (exists) return false

    record.tracks.unshift({ ...track })
    record.playlist.trackCount = record.tracks.length
    record.playlist.coverUrl = record.tracks[0]?.coverUrl || record.playlist.coverUrl
    this.atomicWrite()
    return true
  }

  removeTrackFromMixedPlaylist(playlistId: string, trackUid: string): boolean {
    const record = this.data.mixedPlaylists.find((item) => item.playlist.id === playlistId)
    if (!record) return false
    const before = record.tracks.length
    record.tracks = record.tracks.filter((t) => t.uid !== trackUid)
    if (record.tracks.length !== before) {
      record.playlist.trackCount = record.tracks.length
      record.playlist.coverUrl = record.tracks[0]?.coverUrl
      this.atomicWrite()
      return true
    }
    return false
  }

  // --- Hybrid Extras (Cross-platform tracks embedded into native platform playlists) ---

  getHybridExtras(playlistId: string): UnifiedTrack[] {
    const list = this.data.hybridExtras[playlistId]
    return Array.isArray(list) ? [...list] : []
  }

  addHybridExtra(playlistId: string, track: UnifiedTrack): boolean {
    if (!this.data.hybridExtras[playlistId]) {
      this.data.hybridExtras[playlistId] = []
    }
    const list = this.data.hybridExtras[playlistId]
    if (list.some((item) => item.uid === track.uid)) {
      return false
    }
    list.unshift({ ...track })
    this.atomicWrite()
    return true
  }

  removeHybridExtra(playlistId: string, trackUid: string): boolean {
    const list = this.data.hybridExtras[playlistId]
    if (!Array.isArray(list) || list.length === 0) return false
    const next = list.filter((item) => item.uid !== trackUid)
    if (next.length === list.length) return false
    if (next.length === 0) {
      delete this.data.hybridExtras[playlistId]
    } else {
      this.data.hybridExtras[playlistId] = next
    }
    this.atomicWrite()
    return true
  }

  clearHybridExtras(playlistId: string): void {
    if (this.data.hybridExtras[playlistId]) {
      delete this.data.hybridExtras[playlistId]
      this.atomicWrite()
    }
  }

  // --- Liked Tracks Cache ---

  getLikedTracks(): UnifiedTrack[] {
    return this.data.likedTracks.map((t) => ({ ...t, liked: true }))
  }

  getLikedUids(): string[] {
    return this.data.likedTracks.map((t) => t.uid)
  }

  isLiked(trackUid: string): boolean {
    return this.data.likedTracks.some((t) => t.uid === trackUid)
  }

  setTrackLiked(track: UnifiedTrack, liked: boolean): string[] {
    const existingIdx = this.data.likedTracks.findIndex((t) => t.uid === track.uid)
    if (liked) {
      const normalizedTrack: UnifiedTrack = { ...track, liked: true }
      if (existingIdx >= 0) {
        this.data.likedTracks[existingIdx] = normalizedTrack
      } else {
        this.data.likedTracks.unshift(normalizedTrack)
      }
      this.atomicWrite()
    } else if (existingIdx >= 0) {
      this.data.likedTracks.splice(existingIdx, 1)
      this.atomicWrite()
    }
    return this.getLikedUids()
  }

  // --- Desktop Floating Lyric Config ---

  getDesktopLyricConfig(): DesktopLyricConfig {
    return { ...this.data.desktopLyric }
  }

  updateDesktopLyricConfig(patch: Partial<DesktopLyricConfig>): DesktopLyricConfig {
    const current = this.data.desktopLyric
    const next: DesktopLyricConfig = {
      visible: typeof patch.visible === 'boolean' ? patch.visible : current.visible,
      locked: typeof patch.locked === 'boolean' ? patch.locked : current.locked,
      fontSize:
        typeof patch.fontSize === 'number'
          ? Math.min(56, Math.max(14, Math.round(patch.fontSize)))
          : current.fontSize,
      dualLine: typeof patch.dualLine === 'boolean' ? patch.dualLine : current.dualLine,
      theme:
        patch.theme === 'moonlight' || patch.theme === 'champagne' || patch.theme === 'mist'
          ? patch.theme
          : current.theme
    }
    this.data.desktopLyric = next
    this.atomicWrite()
    return { ...next }
  }
}
