import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowLeftRight,
  Disc,
  Heart,
  ListMusic,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Trash2
} from 'lucide-react'
import type { ResolvedPlayback, UnifiedPlaylist, UnifiedTrack } from '../../../shared/types'

export interface TrackStageProps {
  eyebrow?: string
  title: string
  subtitle?: string
  tracks: UnifiedTrack[]
  isLoading: boolean
  currentTrack: UnifiedTrack | null
  isPlaying: boolean
  resolvedByUid: Record<string, ResolvedPlayback>
  likedUids: Set<string>
  playlists: UnifiedPlaylist[]
  canRemoveFromCurrent: boolean
  onPlayTrack: (track: UnifiedTrack, queue: UnifiedTrack[]) => void
  onTogglePlayCurrent: () => void
  onPlayAll: (tracks: UnifiedTrack[]) => void
  onToggleLike: (track: UnifiedTrack) => void
  onOpenSourcePicker: (track: UnifiedTrack) => void
  onAddTrackToPlaylist: (playlistId: string, track: UnifiedTrack) => void
  onQuickCreateAndAdd: (track: UnifiedTrack) => void
  onRemoveTrackFromCurrent: (track: UnifiedTrack) => void
  onSearchArtist: (artist: string) => void
}

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return '--:--'
  const totalSec = Math.floor(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

const ROW_HEIGHT = 52
const VIRTUAL_OVERSCAN = 12
const VIRTUAL_THRESHOLD = 60

export const TrackStage: React.FC<TrackStageProps> = ({
  title,
  tracks,
  isLoading,
  currentTrack,
  isPlaying,
  resolvedByUid,
  likedUids,
  playlists,
  canRemoveFromCurrent,
  onPlayTrack,
  onTogglePlayCurrent,
  onPlayAll,
  onToggleLike,
  onOpenSourcePicker,
  onAddTrackToPlaylist,
  onQuickCreateAndAdd,
  onRemoveTrackFromCurrent,
  onSearchArtist
}) => {
  const [openAddMenuUid, setOpenAddMenuUid] = useState<string | null>(null)
  const [brokenCovers, setBrokenCovers] = useState<Record<string, boolean>>({})
  const [visibleRange, setVisibleRange] = useState<{ start: number; end: number }>({
    start: 0,
    end: 60
  })
  const menuAnchorRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const useVirtual = tracks.length > VIRTUAL_THRESHOLD

  useEffect(() => {
    setBrokenCovers({})
    if (stageRef.current) {
      stageRef.current.scrollTop = 0
    }
  }, [title])

  useEffect(() => {
    if (!useVirtual) return
    const stage = stageRef.current
    if (!stage) return

    let rafId = 0
    const computeRange = () => {
      rafId = 0
      const listTop = listRef.current ? listRef.current.offsetTop : 180
      const scrollTop = Math.max(0, stage.scrollTop - listTop)
      const viewH = stage.clientHeight || 680
      const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - VIRTUAL_OVERSCAN)
      const end = Math.min(
        tracks.length,
        Math.ceil((scrollTop + viewH) / ROW_HEIGHT) + VIRTUAL_OVERSCAN
      )
      setVisibleRange((prev) =>
        prev.start === start && prev.end === end ? prev : { start, end }
      )
    }

    const onScrollOrResize = () => {
      if (!rafId) rafId = window.requestAnimationFrame(computeRange)
    }

    computeRange()
    stage.addEventListener('scroll', onScrollOrResize, { passive: true })
    window.addEventListener('resize', onScrollOrResize)
    return () => {
      stage.removeEventListener('scroll', onScrollOrResize)
      window.removeEventListener('resize', onScrollOrResize)
      if (rafId) window.cancelAnimationFrame(rafId)
    }
  }, [useVirtual, tracks.length])

  useEffect(() => {
    const onOutside = (e: MouseEvent): void => {
      if (menuAnchorRef.current && !menuAnchorRef.current.contains(e.target as Node)) {
        setOpenAddMenuUid(null)
      }
    }
    window.addEventListener('mousedown', onOutside)
    return () => window.removeEventListener('mousedown', onOutside)
  }, [])

  const targetPlaylists = playlists.filter(
    (p) => p.kind === 'mixed' || p.kind === 'netease' || p.kind === 'qqmusic'
  )
  const headCover = tracks[0]?.coverUrl || ''
  const headCoverBroken = Boolean(brokenCovers['__head__'])

  const renderSourceLabel = (track: UnifiedTrack) => {
    const resolved = resolvedByUid[track.uid]
    const predictedFallback =
      (!track.playable || track.previewOnly) &&
      track.matchedAlt &&
      track.matchedAlt.playable &&
      !track.matchedAlt.previewOnly

    if (resolved?.isFallback && resolved.actualPlatform !== track.platform) {
      return (
        <span className="source-tag" title="已切换到其他音源">
          {track.platform === 'netease' ? '网易→QQ' : 'QQ→网易'}
        </span>
      )
    }
    if (predictedFallback && track.matchedAlt) {
      return (
        <span className="source-tag" title="播放时将使用其他音源">
          {track.platform === 'netease' ? '网易→QQ' : 'QQ→网易'}
        </span>
      )
    }
    return <span className="source-tag">{track.platform === 'netease' ? '网易' : 'QQ'}</span>
  }

  return (
    <main className="track-stage" ref={stageRef}>
      <div className="stage-head">
        <div className="stage-cover">
          {headCover && !headCoverBroken ? (
            <img
              src={headCover}
              alt=""
              className="stage-cover-img"
              onError={() => setBrokenCovers((prev) => ({ ...prev, __head__: true }))}
            />
          ) : (
            <Disc size={30} />
          )}
        </div>
        <div className="stage-head-info">
          <h1 className="stage-title">{title}</h1>
          <div className="stage-head-sub">
            <span className="stage-count">
              {tracks.length} 首歌曲
              {isLoading ? ' · 加载中' : ''}
            </span>
            <button
              type="button"
              className="btn-play-all"
              disabled={tracks.length === 0}
              onClick={() => onPlayAll(tracks)}
            >
              <Play size={13} fill="currentColor" />
              <span>播放全部</span>
            </button>
          </div>
        </div>
      </div>

      <div className="track-table-header">
        <span className="th-index">#</span>
        <span>歌曲</span>
        <span>专辑</span>
        <span>来源</span>
        <span className="th-duration">时长</span>
        <span />
      </div>

      {isLoading ? (
        <div className="stage-empty">
          <RefreshCw size={18} className="spin-anim" />
          <span>加载中</span>
        </div>
      ) : tracks.length === 0 ? (
        <div className="stage-empty">
          <Disc size={26} />
          <span>暂无歌曲</span>
          <span className="stage-empty-sub">搜索歌曲并添加到歌单</span>
        </div>
      ) : (
        <div
          className="track-list"
          ref={listRef}
          style={
            useVirtual
              ? {
                  paddingTop: visibleRange.start * ROW_HEIGHT,
                  paddingBottom: Math.max(0, tracks.length - visibleRange.end) * ROW_HEIGHT
                }
              : undefined
          }
        >
          {(useVirtual ? tracks.slice(visibleRange.start, visibleRange.end) : tracks).map(
            (track, localIdx) => {
              const idx = useVirtual ? visibleRange.start + localIdx : localIdx
            const isActive = currentTrack?.uid === track.uid
            const isLiked = likedUids.has(track.uid) || Boolean(track.liked)
            const isMenuOpen = openAddMenuUid === track.uid
            const isHardGrey =
              !track.playable && (!track.matchedAlt || !track.matchedAlt.playable)

            return (
              <div
                key={`${track.uid}-${idx}`}
                className={`track-row ${isActive ? 'is-active' : ''} ${
                  isHardGrey ? 'is-unplayable' : ''
                }`}
                onDoubleClick={() => onPlayTrack(track, tracks)}
              >
                <div className="track-col-index">
                  {isActive ? (
                    <>
                      <span className="track-index-num">
                        <span className={`eq-bars ${!isPlaying ? 'is-paused' : ''}`}>
                          <span className="eq-bar" />
                          <span className="eq-bar" />
                          <span className="eq-bar" />
                        </span>
                      </span>
                      <button
                        type="button"
                        className="track-row-play-trigger"
                        onClick={onTogglePlayCurrent}
                        title={isPlaying ? '暂停' : '播放'}
                      >
                        {isPlaying ? (
                          <Pause size={13} fill="currentColor" />
                        ) : (
                          <Play size={13} fill="currentColor" />
                        )}
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="track-index-num">{String(idx + 1).padStart(2, '0')}</span>
                      <button
                        type="button"
                        className="track-row-play-trigger"
                        onClick={() => onPlayTrack(track, tracks)}
                        title="播放"
                      >
                        <Play size={13} fill="currentColor" />
                      </button>
                    </>
                  )}
                </div>

                <div className="track-col-main">
                  <div className="track-cover-wrap">
                    {track.coverUrl && !brokenCovers[track.uid] ? (
                      <img
                        src={track.coverUrl}
                        alt=""
                        className="track-cover-img"
                        loading="lazy"
                        onError={() =>
                          setBrokenCovers((prev) => ({ ...prev, [track.uid]: true }))
                        }
                      />
                    ) : (
                      <div className="track-cover-fallback">
                        <Disc size={14} />
                      </div>
                    )}
                    <button
                      type="button"
                      className="track-cover-play"
                      onClick={(e) => {
                        e.stopPropagation()
                        if (isActive) {
                          onTogglePlayCurrent()
                        } else {
                          onPlayTrack(track, tracks)
                        }
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                      title={isActive ? (isPlaying ? '暂停' : '播放') : '播放'}
                    >
                      {isActive && isPlaying ? (
                        <Pause size={14} fill="currentColor" />
                      ) : (
                        <Play size={14} fill="currentColor" />
                      )}
                    </button>
                  </div>
                  <div className="track-title-group">
                    <span className="track-title" title={track.title}>
                      {track.title}
                    </span>
                    <span className="track-artists" title={track.artists.join(' / ')}>
                      {track.artists.map((artist, idx) => (
                        <React.Fragment key={`${artist}-${idx}`}>
                          {idx > 0 && <span className="artist-sep"> / </span>}
                          <button
                            type="button"
                            className="artist-link"
                            onClick={(e) => {
                              e.stopPropagation()
                              onSearchArtist(artist)
                            }}
                            onDoubleClick={(e) => e.stopPropagation()}
                            title={`查看 ${artist} 的歌曲`}
                          >
                            {artist}
                          </button>
                        </React.Fragment>
                      ))}
                    </span>
                  </div>
                </div>

                <div className="track-col-album" title={track.album}>
                  {track.album || ''}
                </div>

                <div className="track-col-source">{renderSourceLabel(track)}</div>

                <div className="track-col-duration">{formatDuration(track.durationMs)}</div>

                <div className="track-col-actions">
                  <button
                    type="button"
                    className={`track-action-btn ${isLiked ? 'is-liked' : ''}`}
                    onClick={() => onToggleLike(track)}
                    title={isLiked ? '取消喜欢' : '喜欢'}
                  >
                    <Heart size={14} fill={isLiked ? 'currentColor' : 'none'} />
                  </button>

                  <div
                    className={`track-hover-group ${isMenuOpen ? 'is-menu-open' : ''}`}
                    ref={isMenuOpen ? menuAnchorRef : undefined}
                  >
                    <button
                      type="button"
                      className="track-action-btn"
                      onClick={() => onOpenSourcePicker(track)}
                      title="切换音源"
                    >
                      <ArrowLeftRight size={13} />
                    </button>

                    <div className="playlist-menu-anchor">
                      <button
                        type="button"
                        className="track-action-btn"
                        onClick={() =>
                          setOpenAddMenuUid((prev) => (prev === track.uid ? null : track.uid))
                        }
                        title="添加到歌单"
                      >
                        <Plus size={14} />
                      </button>

                      {isMenuOpen && (
                        <div className="playlist-dropdown">
                          <div className="playlist-dropdown-label">添加到歌单</div>
                          {targetPlaylists.map((pl) => (
                            <button
                              key={pl.id}
                              type="button"
                              className="playlist-dropdown-item"
                              onClick={() => {
                                setOpenAddMenuUid(null)
                                onAddTrackToPlaylist(pl.id, track)
                              }}
                            >
                              <span
                                style={{
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap'
                                }}
                              >
                                {pl.name.replace(/\s*\/\/.*$/g, '').trim() || pl.name}
                              </span>
                            </button>
                          ))}
                          <button
                            type="button"
                            className="playlist-dropdown-item"
                            onClick={() => {
                              setOpenAddMenuUid(null)
                              onQuickCreateAndAdd(track)
                            }}
                          >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <ListMusic size={12} />
                              新建歌单并添加
                            </span>
                          </button>
                        </div>
                      )}
                    </div>

                    {canRemoveFromCurrent && (
                      <button
                        type="button"
                        className="track-action-btn"
                        onClick={() => onRemoveTrackFromCurrent(track)}
                        title="从歌单移除"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </main>
  )
}
