import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import type {
  AccountStatus,
  DesktopLyricConfig,
  LyricPayload,
  PlatformId,
  RecommendationPayload,
  ResolvedPlayback,
  UnifiedPlaylist,
  UnifiedTrack
} from '../../shared/types'
import { findActiveLineIndex } from '../../shared/lyricsParser'
import { ambientEngine } from './audio/ambientEngine'
import { ImmersiveLyrics } from './components/ImmersiveLyrics'
import { PlayerBar, type PlayMode } from './components/PlayerBar'
import { RecommendPage } from './components/RecommendPage'
import {
  Sidebar,
  VIEW_RECOMMEND,
  VIEW_SEARCH
} from './components/Sidebar'
import { SourcePickerModal } from './components/SourcePickerModal'
import { TitleBar, type SearchMode } from './components/TitleBar'
import { TrackStage } from './components/TrackStage'

interface ToastItem {
  id: number
  text: string
  tone?: 'default' | 'champagne'
}

/** Strip decorative " // xxx" suffixes from names before showing them. */
function cleanLabel(name?: string | null): string {
  const raw = (name || '').trim()
  return (
    raw
      .replace(/\s*\/\/.*$/g, '')
      .replace(/\s*·\s*(网易云音乐|网易云|QQ\s*音乐|QQ音乐)\s*$/i, '')
      .trim() || raw
  )
}

const DEFAULT_ACCOUNTS: Record<PlatformId, AccountStatus> = {
  netease: { platform: 'netease', loggedIn: false },
  qqmusic: { platform: 'qqmusic', loggedIn: false }
}

const DEFAULT_LYRIC_CONFIG: DesktopLyricConfig = {
  visible: false,
  locked: false,
  fontSize: 28,
  dualLine: true,
  theme: 'moonlight'
}

export const App: React.FC = () => {
  // Accounts & Playlists
  const [accounts, setAccounts] = useState<Record<PlatformId, AccountStatus>>(DEFAULT_ACCOUNTS)
  const [playlists, setPlaylists] = useState<UnifiedPlaylist[]>([])
  const [isRefreshingPlaylists, setIsRefreshingPlaylists] = useState(false)
  const [likedUids, setLikedUids] = useState<Set<string>>(new Set())

  // Navigation & Stage Data
  const [activeView, setActiveView] = useState<string>(VIEW_RECOMMEND)
  const [lastNonSearchView, setLastNonSearchView] = useState<string>(VIEW_RECOMMEND)
  const [recommendations, setRecommendations] = useState<RecommendationPayload>({
    source: 'none',
    daily: [],
    playlists: [],
    roam: []
  })
  const [isRefreshingRecommendations, setIsRefreshingRecommendations] = useState(false)
  const [recPlatform, setRecPlatform] = useState<PlatformId>('netease')
  const [isRoaming, setIsRoaming] = useState(false)
  const [isRoamLoading, setIsRoamLoading] = useState(false)
  const [activePlaylistDetail, setActivePlaylistDetail] = useState<{
    playlist: UnifiedPlaylist | null
    tracks: UnifiedTrack[]
  }>({ playlist: null, tracks: [] })
  const [isStageLoading, setIsStageLoading] = useState(true)

  // Search State
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMode, setSearchMode] = useState<SearchMode>('merged')
  const [isSearching, setIsSearching] = useState(false)
  const [searchResults, setSearchResults] = useState<{
    merged: UnifiedTrack[]
    netease: UnifiedTrack[]
    qqmusic: UnifiedTrack[]
  }>({
    merged: [],
    netease: [],
    qqmusic: []
  })

  // Playback & Queue State
  const [queue, setQueue] = useState<UnifiedTrack[]>([])
  const [currentTrack, setCurrentTrack] = useState<UnifiedTrack | null>(null)
  const [currentResolved, setCurrentResolved] = useState<ResolvedPlayback | null>(null)
  const [resolvedByUid, setResolvedByUid] = useState<Record<string, ResolvedPlayback>>({})
  const [currentLyrics, setCurrentLyrics] = useState<LyricPayload | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [currentTimeMs, setCurrentTimeMs] = useState(0)
  const [durationMs, setDurationMs] = useState(0)
  const [playMode, setPlayMode] = useState<PlayMode>('loop')

  // Audio & Ambient Mixer State
  const [volume, setVolume] = useState(0.35)
  const [muted, setMuted] = useState(false)
  const [rainLevel, setRainLevel] = useState(0)
  const [vinylLevel, setVinylLevel] = useState(0)
  const [fallbackSynthActive, setFallbackSynthActive] = useState(false)
  const [vipFallbackBannerTrack, setVipFallbackBannerTrack] = useState<UnifiedTrack | null>(null)

  // Overlays & Modals
  const [immersiveOpen, setImmersiveOpen] = useState(false)
  const [sourcePickerTrack, setSourcePickerTrack] = useState<UnifiedTrack | null>(null)
  const [ambientColor, setAmbientColor] = useState('#16161A')
  const [coverAccent, setCoverAccent] = useState('#F2F2F4')
  const [desktopLyricConfig, setDesktopLyricConfig] =
    useState<DesktopLyricConfig>(DEFAULT_LYRIC_CONFIG)
  const [toasts, setToasts] = useState<ToastItem[]>([])

  // Refs for audio & high-frequency sync loop
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const playReqIdRef = useRef(0)
  const toastSeqRef = useRef(0)
  const syncStateRef = useRef({
    track: null as UnifiedTrack | null,
    resolved: null as ResolvedPlayback | null,
    lyrics: null as LyricPayload | null,
    isPlaying: false,
    durationMs: 0
  })
  const recPlatformRef = useRef<PlatformId>(recPlatform)
  recPlatformRef.current = recPlatform
  const isRoamingRef = useRef<boolean>(isRoaming)
  isRoamingRef.current = isRoaming
  const recommendationsRef = useRef<RecommendationPayload>(recommendations)
  recommendationsRef.current = recommendations
  const roamFetchingRef = useRef(false)

  syncStateRef.current = {
    track: currentTrack,
    resolved: currentResolved,
    lyrics: currentLyrics,
    isPlaying,
    durationMs
  }

  const pushToast = useCallback((text: string, tone: 'default' | 'champagne' = 'default') => {
    const id = ++toastSeqRef.current
    setToasts((prev) => [...prev.slice(-2), { id, text, tone }])
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id))
    }, 3200)
  }, [])

  // Broadcast playback + karaoke line state to Desktop Floating Lyrics window
  const broadcastSyncAtTime = useCallback((timeMs: number, playingOverride?: boolean) => {
    const { track, resolved, lyrics, isPlaying: playingNow, durationMs: dur } =
      syncStateRef.current
    const lines = lyrics?.lines ?? []
    const idx = findActiveLineIndex(lines, timeMs)
    const currentLine = idx >= 0 && idx < lines.length ? lines[idx] : null
    const nextLine =
      idx >= 0
        ? idx + 1 < lines.length
          ? lines[idx + 1]
          : null
        : lines.length > 0
          ? lines[0]
          : null

    window.nocturne.broadcastPlaybackState({
      track,
      isPlaying: playingOverride ?? playingNow,
      currentTimeMs: timeMs,
      durationMs: dur || track?.durationMs || 0,
      currentLine,
      nextLine,
      actualPlatform: resolved?.actualPlatform ?? track?.platform,
      isFallback: resolved?.isFallback,
      qualityLabel: resolved?.qualityLabel ?? track?.qualityTag
    })
  }, [])

  // Refresh playlists helper
  const refreshPlaylists = useCallback(async () => {
    setIsRefreshingPlaylists(true)
    try {
      const [pls, likedList] = await Promise.all([
        window.nocturne.getPlaylists(),
        window.nocturne.getLikedUids()
      ])
      setPlaylists((pls || []).filter((p) => p.kind !== 'liked_merged'))
      setLikedUids(new Set(likedList || []))
    } catch {
      // Keep existing state quietly
    } finally {
      setIsRefreshingPlaylists(false)
    }
  }, [])

  // Load real recommendations (NetEase daily + playlist feed, QQ fallback)
  const refreshRecommendations = useCallback(
    async (platformOverride?: PlatformId | null, forceRefresh = false) => {
      setIsRefreshingRecommendations(true)
      try {
        const rec = await window.nocturne.getRecommendations(
          platformOverride ?? null,
          Boolean(forceRefresh)
        )
        if (rec) {
          setRecommendations({
            source: rec.source || 'none',
            daily: rec.daily || [],
            playlists: rec.playlists || [],
            roam: rec.roam || []
          })
          if (platformOverride) {
            setRecPlatform(platformOverride)
          } else if (rec.source === 'netease' || rec.source === 'qqmusic') {
            setRecPlatform(rec.source)
          }
        }
        return rec
      } catch {
        // Keep the previous recommendations quietly
        return null
      } finally {
        setIsRefreshingRecommendations(false)
      }
    },
    []
  )

  // Load playlist detail when selecting a playlist view
  const loadViewTracks = useCallback(
    async (viewId: string) => {
      if (viewId === VIEW_RECOMMEND || viewId === VIEW_SEARCH) return
      setIsStageLoading(true)
      try {
        const detail = await window.nocturne.getPlaylistDetail(viewId)
        setActivePlaylistDetail({
          playlist: detail.playlist,
          tracks: detail.tracks || []
        })
        const nextCount = detail.playlist.trackCount
        const isRemoteView =
          viewId.startsWith('netease:') || viewId.startsWith('qqmusic:')
        const isConfirmedDetail =
          detail.playlist.id === viewId &&
          detail.playlist.remoteCountConfirmed === true
        if (isRemoteView && isConfirmedDetail && Number.isInteger(nextCount)) {
          setPlaylists((prev) =>
            prev.map((pl) =>
              pl.id === viewId ? { ...pl, trackCount: nextCount } : pl
            )
          )
        }
      } catch {
        setActivePlaylistDetail({ playlist: null, tracks: [] })
      } finally {
        setIsStageLoading(false)
      }
    },
    []
  )

  // Initial darkroom bootstrap
  useEffect(() => {
    if (audioRef.current) {
      ambientEngine.attachAudioElement(audioRef.current)
    }

    let unmounted = false
    const bootstrap = async (): Promise<void> => {
      setIsStageLoading(true)
      setIsRefreshingRecommendations(true)
      try {
        const [acc, rec, pls, liked, lyricCfg] = await Promise.all([
          window.nocturne.getAccounts(),
          window.nocturne.getRecommendations(),
          window.nocturne.getPlaylists(),
          window.nocturne.getLikedUids(),
          window.nocturne.getDesktopLyricConfig()
        ])
        if (unmounted) return
        if (acc) setAccounts(acc)
        if (rec) {
          setRecommendations({
            source: rec.source || 'none',
            daily: rec.daily || [],
            playlists: rec.playlists || [],
            roam: rec.roam || []
          })
          if (rec.source === 'netease' || rec.source === 'qqmusic') {
            setRecPlatform(rec.source)
          }
          if (rec.daily?.length) {
            setQueue(rec.daily)
          }
        }
        if (pls) setPlaylists(pls.filter((p) => p.kind !== 'liked_merged'))
        if (liked) setLikedUids(new Set(liked))
        if (lyricCfg) setDesktopLyricConfig(lyricCfg)
      } catch {
        // Fallback cleanly if backend still initializing
      } finally {
        if (!unmounted) {
          setIsStageLoading(false)
          setIsRefreshingRecommendations(false)
        }
      }
    }

    void bootstrap()

    const unsubAccounts = window.nocturne.onAccountsUpdated((updated) => {
      setAccounts(updated)
      void refreshPlaylists()
      void refreshRecommendations(recPlatformRef.current)
    })

    const unsubLyricCfg = window.nocturne.onDesktopLyricConfig((cfg) => {
      setDesktopLyricConfig(cfg)
    })

    return () => {
      unmounted = true
      unsubAccounts()
      unsubLyricCfg()
    }
  }, [refreshPlaylists, refreshRecommendations])

  // Core track playback resolver
  const playTrack = useCallback(
    async (track: UnifiedTrack, newQueue?: UnifiedTrack[], startAtMs = 0) => {
      const reqId = ++playReqIdRef.current
      if (newQueue && newQueue.length > 0) {
        setQueue(newQueue)
      } else {
        setQueue((prev) => (prev.some((t) => t.uid === track.uid) ? prev : [track, ...prev]))
      }

      const audio = audioRef.current
      if (audio && !audio.paused) {
        await ambientEngine.fadeOutAudio(150)
        audio.pause()
      }

      const safeStartMs = Math.max(0, startAtMs)
      setCurrentTrack(track)
      setCurrentResolved(null)
      setCurrentLyrics(null)
      setCurrentTimeMs(safeStartMs)
      setDurationMs(track.durationMs || 0)
      setVipFallbackBannerTrack(null)

      // Fetch lyrics concurrently
      window.nocturne
        .getLyrics(track)
        .then((payload) => {
          if (playReqIdRef.current === reqId) {
            setCurrentLyrics(payload)
          }
        })
        .catch(() => {
          if (playReqIdRef.current === reqId) {
            setCurrentLyrics(null)
          }
        })

      try {
        const resolved = await window.nocturne.resolvePlayback(track)
        if (playReqIdRef.current !== reqId) return

        setCurrentResolved(resolved)
        setResolvedByUid((prev) => ({ ...prev, [track.uid]: resolved }))

        if (!resolved.url) {
          setIsPlaying(false)
          setVipFallbackBannerTrack(track)
          pushToast(`${track.title} 暂无可用音源，可切换音源或登录会员账号`, 'default')
          broadcastSyncAtTime(0, false)
          return
        }

        ambientEngine.setPlatformTrim(resolved.actualPlatform)

        if (audio) {
          audio.src = resolved.url
          const targetSec = safeStartMs > 500 ? safeStartMs / 1000 : 0
          if (targetSec > 0) {
            const applySeek = () => {
              if (playReqIdRef.current !== reqId) return
              const maxSec = Number.isFinite(audio.duration) && audio.duration > 2 ? audio.duration - 1 : targetSec
              audio.currentTime = Math.min(targetSec, maxSec)
            }
            if (audio.readyState >= 1) {
              applySeek()
            } else {
              audio.addEventListener('loadedmetadata', applySeek, { once: true })
            }
          } else {
            audio.currentTime = 0
          }
          await audio.play()
          if (playReqIdRef.current !== reqId) return
          if (targetSec > 0 && Math.abs(audio.currentTime - targetSec) > 1.5 && Number.isFinite(audio.duration)) {
            audio.currentTime = Math.min(targetSec, Math.max(0, audio.duration - 1))
          }
          setIsPlaying(true)
          ambientEngine.fadeInAudio(280)
        }

        if (resolved.isFallback && resolved.actualPlatform !== track.platform) {
          const arrow =
            track.platform === 'netease' && resolved.actualPlatform === 'qqmusic'
              ? 'N → Q'
              : 'Q → N'
          pushToast(
            `${arrow} 已切换音源`,
            'champagne'
          )
        }
      } catch {
        if (playReqIdRef.current !== reqId) return
        setIsPlaying(false)
        setVipFallbackBannerTrack(track)
        pushToast(`${track.title} 播放加载失败，可尝试切换音源`, 'default')
      }
    },
    [broadcastSyncAtTime, pushToast]
  )

  // Prev / Next / Toggle Play handlers
  const queueRef = useRef<UnifiedTrack[]>([])
  queueRef.current = queue
  const currentTrackRef = useRef<UnifiedTrack | null>(null)
  currentTrackRef.current = currentTrack
  const playModeRef = useRef<PlayMode>('loop')
  playModeRef.current = playMode
  const currentTimeMsRef = useRef<number>(0)
  currentTimeMsRef.current = currentTimeMs
  const durationMsRef = useRef<number>(0)
  durationMsRef.current = durationMs
  const volumeRef = useRef<number>(0.35)
  volumeRef.current = volume
  const restoredSeekMsRef = useRef<number>(0)
  const sessionHydratedRef = useRef<boolean>(false)

  const persistPlaybackSession = useCallback((useBeacon = false) => {
    if (!sessionHydratedRef.current) return
    const cur = currentTrackRef.current
    const audio = audioRef.current
    const liveMs =
      audio && Number.isFinite(audio.currentTime) && audio.currentTime > 0
        ? Math.round(audio.currentTime * 1000)
        : currentTimeMsRef.current
    const body = JSON.stringify({
      track: cur,
      queue: queueRef.current,
      playMode: playModeRef.current,
      currentTimeMs: cur ? Math.max(0, liveMs) : 0,
      durationMs: cur ? durationMsRef.current || cur.durationMs || 0 : 0,
      volume: volumeRef.current
    })
    if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      try {
        navigator.sendBeacon('/api/playback/session', new Blob([body], { type: 'application/json' }))
        return
      } catch {
        // fallback to fetch below
      }
    }
    void fetch('/api/playback/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true
    }).catch(() => {})
  }, [])

  // Restore last playback session on startup (paused by default, with queue, mode, and exact timestamp)
  useEffect(() => {
    let cancelled = false
    fetch('/api/playback/session', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return
        if (data && typeof data.volume === 'number' && Number.isFinite(data.volume)) {
          const savedVol = Math.max(0, Math.min(1, data.volume))
          setVolume(savedVol)
          ambientEngine.setMasterVolume(savedVol)
        }
        if (data && data.track && data.track.uid && !currentTrackRef.current) {
          const track = data.track as UnifiedTrack
          const savedQueue = Array.isArray(data.queue) && data.queue.length > 0 ? (data.queue as UnifiedTrack[]) : [track]
          const savedMode: PlayMode =
            data.playMode === 'single' || data.playMode === 'shuffle' ? data.playMode : 'loop'
          const savedDur = Number(data.durationMs) || track.durationMs || 0
          const rawMs = Math.max(0, Number(data.currentTimeMs) || 0)
          const safeMs = savedDur > 3000 && rawMs >= savedDur - 1500 ? 0 : rawMs

          setQueue(savedQueue)
          setPlayMode(savedMode)
          setCurrentTrack(track)
          setDurationMs(savedDur)
          setCurrentTimeMs(safeMs)
          restoredSeekMsRef.current = safeMs

          window.nocturne
            .getLyrics(track)
            .then((payload) => {
              if (!cancelled && currentTrackRef.current?.uid === track.uid) {
                setCurrentLyrics(payload)
              }
            })
            .catch(() => {})
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) {
          sessionHydratedRef.current = true
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Persist on track, queue, playMode, or pause changes
  useEffect(() => {
    if (!sessionHydratedRef.current || !currentTrack) return
    persistPlaybackSession(false)
  }, [currentTrack, queue, playMode, isPlaying, persistPlaybackSession])

  // Debounced volume persistence (even before playing a track)
  useEffect(() => {
    if (!sessionHydratedRef.current) return
    const timer = window.setTimeout(() => persistPlaybackSession(false), 250)
    return () => window.clearTimeout(timer)
  }, [volume, persistPlaybackSession])

  // Throttled 3s progress save during active playback + flush on close
  useEffect(() => {
    if (!isPlaying) return
    const timer = window.setInterval(() => persistPlaybackSession(false), 3000)
    return () => window.clearInterval(timer)
  }, [isPlaying, persistPlaybackSession])

  useEffect(() => {
    const onUnload = () => persistPlaybackSession(true)
    window.addEventListener('beforeunload', onUnload)
    window.addEventListener('pagehide', onUnload)
    return () => {
      window.removeEventListener('beforeunload', onUnload)
      window.removeEventListener('pagehide', onUnload)
    }
  }, [persistPlaybackSession])

  const fetchRoamBatch = useCallback(
    async (count: number, exclude: string[]): Promise<UnifiedTrack[]> => {
      try {
        const tracks = await window.nocturne.getRoamTracks(
          recPlatformRef.current,
          exclude,
          count
        )
        return Array.isArray(tracks) ? tracks : []
      } catch {
        return []
      }
    },
    []
  )

  const appendRoamTracks = useCallback((tracks: UnifiedTrack[]) => {
    if (!tracks.length) return
    setQueue((prev) => {
      const existing = new Set(prev.map((t) => t.uid))
      const fresh = tracks.filter((t) => !existing.has(t.uid))
      return fresh.length > 0 ? [...prev, ...fresh] : prev
    })
  }, [])

  const handleNext = useCallback(() => {
    const list = queueRef.current
    if (list.length === 0) return
    const cur = currentTrackRef.current
    const mode = playModeRef.current

    if (mode === 'shuffle' && list.length > 1) {
      const candidates = list.filter((t) => t.uid !== cur?.uid)
      const pick = candidates[Math.floor(Math.random() * candidates.length)] ?? list[0]
      void playTrack(pick)
      return
    }

    const idx = cur ? list.findIndex((t) => t.uid === cur.uid) : -1
    if (isRoamingRef.current && idx >= 0 && idx >= list.length - 1) {
      // End of the private-roam queue: pull the next real batch, then keep going.
      void (async () => {
        const more = await fetchRoamBatch(9, list.map((t) => t.uid))
        appendRoamTracks(more)
        if (more.length > 0) {
          void playTrack(more[0])
        } else {
          const fallback = list[(idx + 1) % list.length]
          if (fallback) void playTrack(fallback)
        }
      })()
      return
    }
    const nextTrack = list[(idx + 1) % list.length]
    if (nextTrack) {
      void playTrack(nextTrack)
    }
  }, [appendRoamTracks, fetchRoamBatch, playTrack])

  // Private roam: start playing a batch; refills happen before the queue runs dry.
  const startRoam = useCallback(
    async (freshBatch = false) => {
      setIsRoamLoading(true)
      try {
        let batch: UnifiedTrack[] = []
        if (
          !freshBatch &&
          recommendationsRef.current.source === recPlatformRef.current
        ) {
          batch = recommendationsRef.current.roam || []
        }
        if (!freshBatch && !batch.length) {
          batch = await fetchRoamBatch(9, [])
        } else if (freshBatch) {
          const exclude = queueRef.current.map((t) => t.uid)
          batch = await fetchRoamBatch(6, exclude)
        }
        if (!batch.length) {
          pushToast('暂时无法获取漫游歌曲')
          return
        }
        setRecommendations((prev) => ({ ...prev, roam: batch }))
        setIsRoaming(true)
        setQueue(batch)
        void playTrack(batch[0], batch)
      } finally {
        setIsRoamLoading(false)
      }
    },
    [fetchRoamBatch, playTrack, pushToast]
  )

  const prefetchRoam = useCallback(async () => {
    if (!isRoamingRef.current || roamFetchingRef.current) return
    const list = queueRef.current
    const cur = currentTrackRef.current
    const idx = cur ? list.findIndex((t) => t.uid === cur.uid) : -1
    if (idx < 0) return
    if (list.length - idx - 1 > 2) return
    roamFetchingRef.current = true
    try {
      const more = await fetchRoamBatch(9, list.map((t) => t.uid))
      appendRoamTracks(more)
    } finally {
      roamFetchingRef.current = false
    }
  }, [appendRoamTracks, fetchRoamBatch])

  useEffect(() => {
    if (!isRoaming || !currentTrack) return
    const idx = queue.findIndex((t) => t.uid === currentTrack.uid)
    if (idx < 0) return
    if (queue.length - idx - 1 <= 2) {
      void prefetchRoam()
    }
  }, [currentTrack, isRoaming, prefetchRoam, queue])

  const handleRefreshRecommendations = useCallback(async () => {
    const rec = await refreshRecommendations(recPlatformRef.current, true)
    if (rec && isRoamingRef.current && rec.roam && rec.roam.length > 0) {
      appendRoamTracks(rec.roam)
    }
  }, [appendRoamTracks, refreshRecommendations])

  const handleSelectRecommendationPlatform = useCallback(
    async (platform: PlatformId) => {
      if (platform === recPlatformRef.current) return
      setIsRoaming(false)
      setRecPlatform(platform)
      await refreshRecommendations(platform, false)
    },
    [refreshRecommendations]
  )

  const handlePrev = useCallback(() => {
    const audio = audioRef.current
    if (audio && audio.currentTime > 3.5) {
      audio.currentTime = 0
      setCurrentTimeMs(0)
      broadcastSyncAtTime(0)
      return
    }
    const list = queueRef.current
    if (list.length === 0) return
    const cur = currentTrackRef.current
    const idx = cur ? list.findIndex((t) => t.uid === cur.uid) : 0
    const prevIdx = idx <= 0 ? list.length - 1 : idx - 1
    const prevTrack = list[prevIdx]
    if (prevTrack) {
      void playTrack(prevTrack)
    }
  }, [broadcastSyncAtTime, playTrack])

  const handleTogglePlay = useCallback(() => {
    const audio = audioRef.current
    const cur = currentTrackRef.current

    if (!cur) {
      const list = queueRef.current.length > 0 ? queueRef.current : recommendations.daily
      if (list.length > 0) {
        void playTrack(list[0], list)
      }
      return
    }

    if (!syncStateRef.current.resolved?.url) {
      const resumeMs = restoredSeekMsRef.current
      restoredSeekMsRef.current = 0
      void playTrack(cur, undefined, resumeMs)
      return
    }

    if (!audio) return
    if (audio.paused) {
      audio
        .play()
        .then(() => {
          setIsPlaying(true)
          ambientEngine.fadeInAudio(260)
        })
        .catch(() => {
          setIsPlaying(false)
        })
    } else {
      void ambientEngine.fadeOutAudio(160).then(() => {
        audio.pause()
        setIsPlaying(false)
      })
    }
  }, [playTrack, recommendations.daily])

  const handleSeek = useCallback(
    (timeMs: number) => {
      const audio = audioRef.current
      const clamped = Math.max(0, timeMs)
      if (!syncStateRef.current.resolved?.url) {
        restoredSeekMsRef.current = clamped
      } else if (audio && Number.isFinite(audio.duration)) {
        audio.currentTime = clamped / 1000
      }
      setCurrentTimeMs(clamped)
      broadcastSyncAtTime(clamped)
      persistPlaybackSession(false)
    },
    [broadcastSyncAtTime, persistPlaybackSession]
  )

  // Listen to control actions sent from Desktop Floating Lyrics window
  useEffect(() => {
    const unsubControl = window.nocturne.onLyricControl((action) => {
      if (action === 'togglePlay') {
        handleTogglePlay()
      } else if (action === 'prev') {
        handlePrev()
      } else if (action === 'next') {
        handleNext()
      } else if (action === 'unlock') {
        void window.nocturne.updateDesktopLyricConfig({ locked: false }).then((cfg) => {
          setDesktopLyricConfig(cfg)
          void window.nocturne.setLyricWindowMouseIgnore(false)
          pushToast('桌面悬浮歌词已解锁拖动')
        })
      }
    })
    return () => unsubControl()
  }, [handleNext, handlePrev, handleTogglePlay, pushToast])

  // High-frequency ~40ms throttled sync loop
  useEffect(() => {
    if (!isPlaying) {
      broadcastSyncAtTime(currentTimeMs, false)
      return
    }

    let rafId = 0
    let lastTick = 0

    const loop = (now: number): void => {
      if (now - lastTick >= 40) {
        lastTick = now
        const audio = audioRef.current
        if (audio && !audio.paused) {
          const ms = Math.floor(audio.currentTime * 1000)
          setCurrentTimeMs(ms)
          broadcastSyncAtTime(ms, true)
        }
      }
      rafId = requestAnimationFrame(loop)
    }

    rafId = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(rafId)
  }, [isPlaying, currentLyrics, broadcastSyncAtTime]) // eslint-disable-line react-hooks/exhaustive-deps

  // Re-broadcast immediately when lyrics arrive for current song
  useEffect(() => {
    if (currentTrack) {
      broadcastSyncAtTime(currentTimeMs, isPlaying)
    }
  }, [currentLyrics]) // eslint-disable-line react-hooks/exhaustive-deps

  // Global keyboard shortcuts: Space, Ctrl/Cmd + Left/Right, Esc
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null
      const isInputFocused =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)

      if (e.key === 'Escape') {
        if (sourcePickerTrack) {
          setSourcePickerTrack(null)
          return
        }
        if (immersiveOpen) {
          setImmersiveOpen(false)
          return
        }
      }

      if (isInputFocused) return

      if (e.code === 'Space') {
        e.preventDefault()
        handleTogglePlay()
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'ArrowLeft') {
        e.preventDefault()
        handlePrev()
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'ArrowRight') {
        e.preventDefault()
        handleNext()
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleNext, handlePrev, handleTogglePlay, immersiveOpen, sourcePickerTrack])

  // Search handlers
  const handleSearchSubmit = useCallback(async (q: string, mode: SearchMode) => {
    const trimmed = q.trim()
    if (!trimmed) return
    setIsSearching(true)
    setActiveView((prev) => {
      if (prev !== VIEW_SEARCH) {
        setLastNonSearchView(prev)
      }
      return VIEW_SEARCH
    })

    try {
      const res = await window.nocturne.search(trimmed, mode)
      setSearchResults({
        merged: res.merged || [],
        netease: res.netease || [],
        qqmusic: res.qqmusic || []
      })
    } catch {
      setSearchResults({ merged: [], netease: [], qqmusic: [] })
    } finally {
      setIsSearching(false)
    }
  }, [])

  const handleSearchModeChange = (mode: SearchMode): void => {
    setSearchMode(mode)
    if (searchQuery.trim()) {
      void handleSearchSubmit(searchQuery, mode)
    }
  }

  // Artist name click: smoothly close the lyrics page and search both sources
  const handleSearchArtist = useCallback(
    (artist: string) => {
      const q = artist.trim()
      if (!q) return
      setImmersiveOpen(false)
      setSearchQuery(q)
      setSearchMode('merged')
      void handleSearchSubmit(q, 'merged')
    },
    [handleSearchSubmit]
  )

  // Ambient cover color: current track cover, otherwise the current playlist cover.
  const currentViewPlaylist =
    activeView === VIEW_RECOMMEND || activeView === VIEW_SEARCH
      ? null
      : activePlaylistDetail.playlist ?? playlists.find((p) => p.id === activeView) ?? null
  const ambientCoverUrl =
    currentTrack?.coverUrl ||
    currentViewPlaylist?.coverUrl ||
    recommendations.daily[0]?.coverUrl ||
    recommendations.playlists[0]?.coverUrl ||
    ''

  // Ambient cover color for the main window's soft background glow
  useEffect(() => {
    const url = ambientCoverUrl
    if (!url) {
      setAmbientColor('#16161A')
      setCoverAccent('#F2F2F4')
      return
    }
    let cancelled = false
    fetch('/api/lyric/cover-color?url=' + encodeURIComponent(url), { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return
        const accent = String(data.color || '')
        const amb = String(data.ambient || '')
        if (/^#[0-9a-fA-F]{6}$/.test(amb)) {
          setAmbientColor(amb)
        } else if (/^#[0-9a-fA-F]{6}$/.test(accent) && accent.toUpperCase() !== '#FFFFFF') {
          setAmbientColor(accent)
        } else {
          setAmbientColor('#5A4434')
        }
        setCoverAccent(/^#[0-9a-fA-F]{6}$/.test(accent) ? accent : '#F2F2F4')
      })
      .catch(() => {
        if (!cancelled) {
          setAmbientColor('#5A4434')
          setCoverAccent('#F2F2F4')
        }
      })
    return () => {
      cancelled = true
    }
  }, [ambientCoverUrl])

  const handleClearSearch = (): void => {
    setSearchQuery('')
    setActiveView(lastNonSearchView)
  }

  // Navigation handler
  const handleSelectView = (viewId: string): void => {
    setActiveView(viewId)
    setLastNonSearchView(viewId)
    if (viewId !== VIEW_RECOMMEND && viewId !== VIEW_SEARCH) {
      void loadViewTracks(viewId)
    }
  }

  // Account Login / Logout
  const handleLogin = async (platform: PlatformId): Promise<void> => {
    try {
      const status = await window.nocturne.openLoginWindow(platform)
      setAccounts((prev) => ({ ...prev, [platform]: status }))
      if (status.loggedIn) {
        pushToast(
          `${platform === 'netease' ? '网易云音乐' : 'QQ 音乐'}已登录${
            status.nickname ? `：${status.nickname}` : ''
          }`,
          'champagne'
        )
        await refreshPlaylists()
        void refreshRecommendations(recPlatformRef.current)
        // If current track was waiting on VIP unlock, automatically retry playing it!
        if (vipFallbackBannerTrack) {
          void playTrack(vipFallbackBannerTrack)
        }
      }
    } catch {
      pushToast('登录窗口已关闭')
    }
  }

  const handleLogout = async (platform: PlatformId): Promise<void> => {
    await window.nocturne.logout(platform)
    const updated = await window.nocturne.getAccounts()
    setAccounts(updated)
    await refreshPlaylists()
    void refreshRecommendations(recPlatformRef.current)
    pushToast(`已退出${platform === 'netease' ? '网易云音乐' : 'QQ 音乐'}`)
  }

  // Playlist CRUD & Like Synchronization
  const handleCreateMixedPlaylist = async (name: string): Promise<void> => {
    const created = await window.nocturne.createMixedPlaylist(name)
    await refreshPlaylists()
    setActiveView(created.id)
    setLastNonSearchView(created.id)
    await loadViewTracks(created.id)
    pushToast(`已创建歌单「${cleanLabel(created.name)}」`, 'champagne')
  }

  const handleRenamePlaylist = async (playlistId: string, newName: string): Promise<void> => {
    try {
      await window.nocturne.renamePlaylist(playlistId, newName)
    } catch {
      pushToast('歌单重命名失败')
      return
    }
    await refreshPlaylists()
    if (activeView === playlistId) {
      await loadViewTracks(playlistId)
    }
    pushToast('歌单名称已更新')
  }

  const handleDeletePlaylist = async (playlistId: string): Promise<void> => {
    try {
      await window.nocturne.deletePlaylist(playlistId)
    } catch {
      pushToast('歌单删除失败')
      return
    }
    await refreshPlaylists()
    if (activeView === playlistId) {
      setActiveView(VIEW_RECOMMEND)
      setLastNonSearchView(VIEW_RECOMMEND)
    }
    pushToast('已删除歌单')
  }

  const handleToggleLike = async (track: UnifiedTrack): Promise<void> => {
    const nextLiked = activeView !== 'liked:merged' && !likedUids.has(track.uid)

    try {
      const res = await window.nocturne.toggleLike(track, nextLiked)
      setLikedUids(new Set(res.likedUids))
      if (!nextLiked && activeView === 'liked:merged') {
        setActivePlaylistDetail((prev) => {
          if (prev.playlist?.id !== 'liked:merged') return prev
          const tracks = prev.tracks.filter((item) => item.uid !== track.uid)
          return { playlist: { ...prev.playlist, trackCount: tracks.length }, tracks }
        })
      }
      pushToast(
        res.message || (nextLiked ? '已添加到我喜欢' : '已从我喜欢移除'),
        res.syncedRemote ? 'champagne' : 'default'
      )
      void refreshPlaylists()
    } catch {
      pushToast('操作失败')
    }
  }

  const handleAddTrackToPlaylist = async (
    playlistId: string,
    track: UnifiedTrack
  ): Promise<void> => {
    try {
      const res = await window.nocturne.addTrackToPlaylist(playlistId, track)
      pushToast(
        res.message || '已收入歌单',
        res.syncedRemote ? 'champagne' : 'default'
      )
      await refreshPlaylists()
      if (activeView === playlistId) {
        await loadViewTracks(playlistId)
      }
    } catch {
      pushToast('添加失败')
    }
  }

  const handleQuickCreateAndAdd = async (track: UnifiedTrack): Promise<void> => {
    const titleSeed = `${track.artists[0] || '歌曲'} 的歌单`
    const created = await window.nocturne.createMixedPlaylist(titleSeed)
    await window.nocturne.addTrackToPlaylist(created.id, track)
    await refreshPlaylists()
    pushToast(`已创建「${cleanLabel(created.name)}」并添加歌曲`, 'champagne')
  }

  const handleRemoveTrackFromCurrent = async (track: UnifiedTrack): Promise<void> => {
    const pl = activePlaylistDetail.playlist
    if (!pl) return
    try {
      const res = await window.nocturne.removeTrackFromPlaylist(pl.id, track)
      pushToast(res.message || '已从歌单移出')
      await loadViewTracks(pl.id)
      await refreshPlaylists()
    } catch {
      pushToast('移除失败')
    }
  }

  // Manual Source Override
  const handleSelectSourceCandidate = async (
    sourceTrack: UnifiedTrack,
    targetCandidate: UnifiedTrack | null
  ): Promise<void> => {
    await window.nocturne.setManualOverride(sourceTrack.uid, targetCandidate)
    if (targetCandidate) {
      pushToast(
        `已选择${targetCandidate.platform === 'netease' ? '网易云' : 'QQ 音乐'}音源`,
        'champagne'
      )
    } else {
      pushToast('已恢复自动选择音源')
    }

    if (currentTrack?.uid === sourceTrack.uid) {
      await playTrack(sourceTrack)
    } else if (targetCandidate) {
      await playTrack(sourceTrack)
    }
  }

  // Desktop Floating Lyrics Settings update
  const handleUpdateDesktopLyricConfig = async (
    patch: Partial<DesktopLyricConfig>
  ): Promise<void> => {
    const updated = await window.nocturne.updateDesktopLyricConfig(patch)
    setDesktopLyricConfig(updated)
    if (typeof patch.locked === 'boolean') {
      await window.nocturne.setLyricWindowMouseIgnore(patch.locked)
    }
    if (patch.visible === true) {
      broadcastSyncAtTime(currentTimeMs, isPlaying)
    }
  }

  // Derive stage tracks & heading
  const stageData = useMemo(() => {
    if (activeView === VIEW_SEARCH) {
      const list =
        searchMode === 'netease'
          ? searchResults.netease
          : searchMode === 'qqmusic'
            ? searchResults.qqmusic
            : searchResults.merged
      return {
        eyebrow: '',
        title: searchQuery ? `“${searchQuery}”` : '搜索',
        subtitle: '',
        tracks: list,
        loading: isSearching,
        canRemove: false
      }
    }

    if (activeView === VIEW_RECOMMEND) {
      return {
        eyebrow: '',
        title: '推荐',
        subtitle: '',
        tracks: recommendations.daily,
        loading: isRefreshingRecommendations,
        canRemove: false
      }
    }

    const pl =
      activePlaylistDetail.playlist ?? playlists.find((item) => item.id === activeView) ?? null

    return {
      eyebrow: '',
      title: cleanLabel(pl?.name) || '歌单',
      subtitle: '',
      tracks: activePlaylistDetail.tracks,
      loading: isStageLoading,
      canRemove: Boolean(pl && (pl.kind === 'mixed' || pl.editable !== false))
    }
  }, [
    activePlaylistDetail,
    activeView,
    isRefreshingRecommendations,
    isSearching,
    isStageLoading,
    playlists,
    recommendations.daily,
    searchMode,
    searchQuery,
    searchResults
  ])

  const [isCompact, setIsCompact] = useState<boolean>(() => window.innerWidth <= 860)
  const [compactSidebarOpen, setCompactSidebarOpen] = useState(false)

  useEffect(() => {
    const onResize = (): void => {
      const compact = window.innerWidth <= 860
      setIsCompact(compact)
      if (!compact) {
        setCompactSidebarOpen(false)
      }
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  return (
    <div
      className={`nocturne-shell ${isCompact ? 'is-compact' : ''} ${
        isCompact && compactSidebarOpen ? 'is-sidebar-drawer-open' : ''
      }`}
      style={{ '--cover-accent': coverAccent } as React.CSSProperties}
    >
      <div className="nocturne-ambient" aria-hidden="true">
        <div
          className="nocturne-ambient-glow nocturne-ambient-glow--top"
          style={{ backgroundColor: ambientColor }}
        />
        <div className="nocturne-ambient-veil" />
      </div>

      {/* Hidden CORS-safe HTML5 Audio Engine */}
      <audio
        ref={audioRef}
        crossOrigin="anonymous"
        onTimeUpdate={(e) => {
          const el = e.currentTarget
          const ms = Math.floor(el.currentTime * 1000)
          setCurrentTimeMs(ms)
          // rAF stops when the window is minimized; media events keep the floating lyric in sync.
          broadcastSyncAtTime(ms, !el.paused)
        }}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget
          if (Number.isFinite(el.duration) && el.duration > 0) {
            setDurationMs(Math.floor(el.duration * 1000))
          }
        }}
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onEnded={() => {
          if (playModeRef.current === 'one' && audioRef.current) {
            audioRef.current.currentTime = 0
            void audioRef.current.play()
            return
          }
          handleNext()
        }}
        onError={() => {
          if (currentTrack) {
            setIsPlaying(false)
            setVipFallbackBannerTrack(currentTrack)
            pushToast(`${currentTrack.title} 音频流中断，可点击切换音源`, 'default')
          }
        }}
      />

      {/* Borderless Drag TitleBar */}
      <TitleBar
        accounts={accounts}
        searchQuery={searchQuery}
        searchMode={searchMode}
        isSearching={isSearching}
        onSearchQueryChange={setSearchQuery}
        onSearchSubmit={(q, mode) => void handleSearchSubmit(q, mode)}
        onSearchModeChange={handleSearchModeChange}
        onClearSearch={handleClearSearch}
        onLogin={(platform) => void handleLogin(platform)}
        onLogout={(platform) => void handleLogout(platform)}
        showSidebarToggle={isCompact}
        sidebarOpen={compactSidebarOpen}
        onToggleSidebar={() => setCompactSidebarOpen((prev) => !prev)}
      />

      {vipFallbackBannerTrack && (
        <div className="darkroom-notice-banner">
          <div className="darkroom-notice-text">
            <span>当前歌曲需要会员权限，请登录对应平台账号</span>
          </div>
          <div className="darkroom-notice-actions">
            {!accounts.netease.loggedIn && (
              <button
                type="button"
                className="darkroom-notice-action"
                onClick={() => void handleLogin('netease')}
              >
                登录网易云
              </button>
            )}
            {!accounts.qqmusic.loggedIn && (
              <button
                type="button"
                className="darkroom-notice-action"
                onClick={() => void handleLogin('qqmusic')}
              >
                登录 QQ 音乐
              </button>
            )}
            <button
              type="button"
              className="darkroom-notice-action"
              onClick={() => setSourcePickerTrack(vipFallbackBannerTrack)}
            >
              切换音源
            </button>
            <button
              type="button"
              className="win-btn"
              style={{ width: 24, height: 24 }}
              onClick={() => setVipFallbackBannerTrack(null)}
              title="关闭"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {/* Sidebar + content */}
      <div className="nocturne-body">
        {isCompact && compactSidebarOpen && (
          <div
            className="sidebar-drawer-backdrop"
            onClick={() => setCompactSidebarOpen(false)}
          />
        )}
        <Sidebar
          activeView={activeView}
          playlists={playlists}
          accounts={accounts}
          isRefreshingPlaylists={isRefreshingPlaylists}
          onSelectView={(viewId) => {
            handleSelectView(viewId)
            setCompactSidebarOpen(false)
          }}
          onRefreshPlaylists={() => void refreshPlaylists()}
          onCreateMixedPlaylist={handleCreateMixedPlaylist}
          onRenamePlaylist={handleRenamePlaylist}
          onDeletePlaylist={handleDeletePlaylist}
          onOpenLogin={(platform) => void handleLogin(platform)}
        />

        {activeView === VIEW_RECOMMEND ? (
          <RecommendPage
            recommendations={recommendations}
            accounts={accounts}
            isRefreshing={isRefreshingRecommendations}
            platform={recPlatform}
            onSelectPlatform={(platform) => void handleSelectRecommendationPlatform(platform)}
            isRoaming={isRoaming}
            isRoamLoading={isRoamLoading}
            onStartRoam={() => void startRoam(false)}
            onNextRoam={handleNext}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            onTogglePlayCurrent={handleTogglePlay}
            likedUids={likedUids}
            onRefresh={() => void handleRefreshRecommendations()}
            onPlayTrack={(track, list) => {
              setIsRoaming(false)
              void playTrack(track, list)
            }}
            onPlayAll={(list) => {
              if (list.length > 0) {
                setIsRoaming(false)
                void playTrack(list[0], list)
              }
            }}
            onToggleLike={(track) => void handleToggleLike(track)}
            onOpenPlaylist={(pl) => handleSelectView(pl.id)}
            onOpenLogin={(platform) => void handleLogin(platform)}
            onSearchArtist={handleSearchArtist}
          />
        ) : (
          <TrackStage
            eyebrow={stageData.eyebrow}
            title={stageData.title}
            subtitle={stageData.subtitle}
            tracks={stageData.tracks}
            isLoading={stageData.loading}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            resolvedByUid={resolvedByUid}
            likedUids={activeView === 'liked:merged' ? new Set(stageData.tracks.map((t) => t.uid)) : likedUids}
            playlists={playlists}
            canRemoveFromCurrent={stageData.canRemove}
            onPlayTrack={(track, list) => {
              setIsRoaming(false)
              void playTrack(track, list)
            }}
            onTogglePlayCurrent={handleTogglePlay}
            onPlayAll={(list) => {
              if (list.length > 0) {
                setIsRoaming(false)
                void playTrack(list[0], list)
              }
            }}
            onToggleLike={(track) => void handleToggleLike(track)}
            onOpenSourcePicker={(track) => setSourcePickerTrack(track)}
            onAddTrackToPlaylist={(playlistId, track) =>
              void handleAddTrackToPlaylist(playlistId, track)
            }
            onQuickCreateAndAdd={(track) => void handleQuickCreateAndAdd(track)}
            onRemoveTrackFromCurrent={(track) => void handleRemoveTrackFromCurrent(track)}
            onSearchArtist={handleSearchArtist}
          />
        )}
      </div>

      {/* Player bar */}
      <PlayerBar
        currentTrack={currentTrack}
        resolved={currentResolved}
        isPlaying={isPlaying}
        currentTimeMs={currentTimeMs}
        durationMs={durationMs}
        playMode={playMode}
        volume={volume}
        muted={muted}
        rainLevel={rainLevel}
        vinylLevel={vinylLevel}
        fallbackSynthActive={fallbackSynthActive}
        desktopLyricConfig={desktopLyricConfig}
        queue={queue}
        onTogglePlay={handleTogglePlay}
        onPrev={handlePrev}
        onNext={handleNext}
        onSeek={handleSeek}
        onCyclePlayMode={() =>
          setPlayMode((prev) =>
            prev === 'loop' ? 'shuffle' : prev === 'shuffle' ? 'one' : 'loop'
          )
        }
        onVolumeChange={(vol) => {
          setVolume(vol)
          setMuted(false)
          ambientEngine.setMasterVolume(vol)
        }}
        onToggleMute={() => {
          const next = !muted
          setMuted(next)
          ambientEngine.setMuted(next)
        }}
        onRainLevelChange={(val) => {
          setRainLevel(val)
          ambientEngine.setRainLevel(val)
        }}
        onVinylLevelChange={(val) => {
          setVinylLevel(val)
          ambientEngine.setVinylLevel(val)
        }}
        onToggleFallbackSynth={() => {
          if (ambientEngine.isFallbackSynthActive()) {
            ambientEngine.stopFallbackSynth()
            setFallbackSynthActive(false)
          } else {
            ambientEngine.startFallbackSynth(false)
            setFallbackSynthActive(true)
          }
        }}
        onUpdateDesktopLyricConfig={(patch) => void handleUpdateDesktopLyricConfig(patch)}
        onOpenImmersiveLyrics={() => {
          if (currentTrack) setImmersiveOpen(true)
        }}
        onOpenSourcePicker={(track) => setSourcePickerTrack(track)}
        onSelectQueueTrack={(track) => void playTrack(track)}
        onRemoveFromQueue={(uid) =>
          setQueue((prev) => prev.filter((item) => item.uid !== uid))
        }
        onSearchArtist={handleSearchArtist}
      />

      {/* Source picker */}
      <ImmersiveLyrics
        open={immersiveOpen}
        onClose={() => setImmersiveOpen(false)}
        track={currentTrack}
        resolved={currentResolved}
        lyrics={currentLyrics}
        currentTimeMs={currentTimeMs}
        durationMs={durationMs}
        isPlaying={isPlaying}
        onSeek={handleSeek}
        onTogglePlay={handleTogglePlay}
        onPrev={handlePrev}
        onNext={handleNext}
        onOpenSourcePicker={(track) => setSourcePickerTrack(track)}
        onSearchArtist={handleSearchArtist}
      />

      <SourcePickerModal
        track={sourcePickerTrack}
        currentResolved={
          sourcePickerTrack ? resolvedByUid[sourcePickerTrack.uid] ?? null : null
        }
        onClose={() => setSourcePickerTrack(null)}
        onSelectCandidate={handleSelectSourceCandidate}
      />

      {/* Toasts */}
      {toasts.length > 0 && (
        <div className="darkroom-toast-stack">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`darkroom-toast ${
                t.tone === 'champagne' ? 'darkroom-toast--champagne' : ''
              }`}
            >
              {t.text}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default App
