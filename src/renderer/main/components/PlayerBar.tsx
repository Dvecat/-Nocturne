import React, { useRef, useState } from 'react'
import {
  ChevronRight,
  Disc,
  ListMusic,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Trash2,
  Unlock,
  Volume2,
  VolumeX
} from 'lucide-react'
import type {
  DesktopLyricConfig,
  ResolvedPlayback,
  UnifiedTrack
} from '../../../shared/types'

export type PlayMode = 'loop' | 'one' | 'shuffle'

export interface PlayerBarProps {
  currentTrack: UnifiedTrack | null
  resolved: ResolvedPlayback | null
  isPlaying: boolean
  currentTimeMs: number
  durationMs: number
  playMode: PlayMode
  volume: number
  muted: boolean
  rainLevel: number
  vinylLevel: number
  fallbackSynthActive: boolean
  desktopLyricConfig: DesktopLyricConfig
  queue: UnifiedTrack[]
  onTogglePlay: () => void
  onPrev: () => void
  onNext: () => void
  onSeek: (timeMs: number) => void
  onCyclePlayMode: () => void
  onVolumeChange: (vol: number) => void
  onToggleMute: () => void
  onRainLevelChange: (val: number) => void
  onVinylLevelChange: (val: number) => void
  onToggleFallbackSynth: () => void
  onUpdateDesktopLyricConfig: (patch: Partial<DesktopLyricConfig>) => void
  onOpenImmersiveLyrics: () => void
  onOpenSourcePicker: (track: UnifiedTrack) => void
  onSelectQueueTrack: (track: UnifiedTrack) => void
  onRemoveFromQueue: (uid: string) => void
  onSearchArtist: (artist: string) => void
}

function formatTime(ms: number): string {
  if (!ms || !Number.isFinite(ms) || ms < 0) return '00:00'
  const totalSec = Math.floor(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

export const PlayerBar: React.FC<PlayerBarProps> = ({
  currentTrack,
  isPlaying,
  currentTimeMs,
  durationMs,
  playMode,
  volume,
  muted,
  desktopLyricConfig,
  queue,
  onTogglePlay,
  onPrev,
  onNext,
  onSeek,
  onCyclePlayMode,
  onVolumeChange,
  onToggleMute,
  onUpdateDesktopLyricConfig,
  onOpenImmersiveLyrics,
  onSearchArtist,
  onSelectQueueTrack,
  onRemoveFromQueue
}) => {
  const [queueOpen, setQueueOpen] = useState(false)
  const [isDraggingSeek, setIsDraggingSeek] = useState(false)
  const [dragRatio, setDragRatio] = useState(0)

  const sliderRef = useRef<HTMLDivElement | null>(null)

  const effectiveDuration =
    durationMs > 0 ? durationMs : currentTrack?.durationMs ? currentTrack.durationMs : 0
  const liveRatio =
    effectiveDuration > 0 ? Math.max(0, Math.min(1, currentTimeMs / effectiveDuration)) : 0
  const shownRatio = isDraggingSeek ? dragRatio : liveRatio
  const shownTimeMs = isDraggingSeek ? dragRatio * effectiveDuration : currentTimeMs

  const computeRatioFromClientX = (clientX: number): number => {
    const el = sliderRef.current
    if (!el) return 0
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return 0
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
  }

  const handleSliderPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!currentTrack || effectiveDuration <= 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const ratio = computeRatioFromClientX(e.clientX)
    setIsDraggingSeek(true)
    setDragRatio(ratio)
  }

  const handleSliderPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!isDraggingSeek) return
    setDragRatio(computeRatioFromClientX(e.clientX))
  }

  const handleSliderPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!isDraggingSeek) return
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const finalRatio = computeRatioFromClientX(e.clientX)
    setIsDraggingSeek(false)
    onSeek(Math.floor(finalRatio * effectiveDuration))
  }

  const renderPlayModeIcon = () => {
    if (playMode === 'shuffle') return <Shuffle size={14} />
    if (playMode === 'one') return <Repeat1 size={15} />
    return <Repeat size={14} />
  }

  const playModeTitle =
    playMode === 'shuffle' ? '随机播放' : playMode === 'one' ? '单曲循环' : '列表循环'

  return (
    <>
      <footer className="playerbar">
        <div
          ref={sliderRef}
          className={`player-progress-hit ${isDraggingSeek ? 'is-dragging' : ''}`}
          onPointerDown={handleSliderPointerDown}
          onPointerMove={handleSliderPointerMove}
          onPointerUp={handleSliderPointerUp}
        >
          <div className="player-progress-track">
            <div
              className="player-progress-fill"
              style={{ width: `${(shownRatio * 100).toFixed(2)}%` }}
            />
          </div>
        </div>

        <div className="playerbar-inner">
          <div className="player-left">
            <button
              type="button"
              className="player-cover"
              onClick={onOpenImmersiveLyrics}
              disabled={!currentTrack}
              title="歌词"
            >
              {currentTrack?.coverUrl ? (
                <img
                  src={currentTrack.coverUrl}
                  alt=""
                  className="track-cover-img"
                />
              ) : (
                <div className="track-cover-fallback">
                  <Disc size={20} />
                </div>
              )}
            </button>
            <div className="player-meta">
              <span
                className={`player-title ${currentTrack ? 'is-clickable' : ''}`}
                onClick={onOpenImmersiveLyrics}
                title={currentTrack ? '歌词' : undefined}
              >
                {currentTrack ? currentTrack.title : '未播放'}
              </span>
              <span className="player-artist">
                {currentTrack
                  ? currentTrack.artists.map((artist, idx) => (
                      <React.Fragment key={`${artist}-${idx}`}>
                        {idx > 0 && <span className="artist-sep"> / </span>}
                        <button
                          type="button"
                          className="artist-link"
                          onClick={() => onSearchArtist(artist)}
                          title={`查看 ${artist} 的歌曲`}
                        >
                          {artist}
                        </button>
                      </React.Fragment>
                    ))
                  : '选择歌曲开始播放'}
              </span>
            </div>
          </div>

          <div className="player-center">
            <div className="player-transport">
              <button
                type="button"
                className="transport-btn"
                onClick={onPrev}
                disabled={!currentTrack && queue.length === 0}
                data-tooltip="上一首"
                aria-label="上一首"
              >
                <SkipBack size={16} />
              </button>

              <button
                type="button"
                className="transport-play-btn"
                onClick={onTogglePlay}
                disabled={!currentTrack && queue.length === 0}
                data-tooltip={isPlaying ? '暂停' : '播放'}
                aria-label={isPlaying ? '暂停' : '播放'}
              >
                {isPlaying ? (
                  <Pause size={15} fill="currentColor" />
                ) : (
                  <Play size={15} fill="currentColor" style={{ marginLeft: 2 }} />
                )}
              </button>

              <button
                type="button"
                className="transport-btn"
                onClick={onNext}
                disabled={!currentTrack && queue.length === 0}
                data-tooltip="下一首"
                aria-label="下一首"
              >
                <SkipForward size={16} />
              </button>

              <button
                type="button"
                className={`transport-btn ${playMode !== 'loop' ? 'is-active' : ''}`}
                onClick={onCyclePlayMode}
                data-tooltip={playModeTitle}
                aria-label={playModeTitle}
              >
                {renderPlayModeIcon()}
              </button>
            </div>
          </div>

          <div className="player-right">
            <div className="player-times">
              <span className="time-current">{formatTime(shownTimeMs)}</span>
              <span className="time-sep">/</span>
              <span className="time-duration">{formatTime(effectiveDuration)}</span>
            </div>

            <button
              type="button"
              className={`lyric-glyph-btn lyric-vector-btn ${desktopLyricConfig.visible ? 'is-active' : ''}`}
              onClick={() =>
                onUpdateDesktopLyricConfig({ visible: !desktopLyricConfig.visible })
              }
              data-tooltip={desktopLyricConfig.visible ? '关闭桌面歌词' : '开启桌面歌词'}
              aria-label={desktopLyricConfig.visible ? '关闭桌面歌词' : '开启桌面歌词'}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 20 20"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
                aria-hidden="true"
              >
                <rect
                  x="2.25"
                  y="2.75"
                  width="15.5"
                  height="14.5"
                  rx="3"
                  stroke="currentColor"
                  strokeWidth="1.45"
                />
                <path
                  d="M6.3 6.6L7.3 7.5M5.8 9.6H7.4V13.4L8.6 12.4M10.1 6.9H14.1V13.1C14.1 13.7 13.7 14 13.1 14H12.2M10.1 9.5H12.5M10.3 11.7H12.2V13.3H10.3V11.7Z"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>

            {desktopLyricConfig.locked && (
              <button
                type="button"
                className="lyric-glyph-btn lyric-unlock-btn"
                onClick={() => onUpdateDesktopLyricConfig({ locked: false })}
                data-tooltip="解锁桌面歌词"
                aria-label="解锁桌面歌词"
              >
                <Unlock size={14} />
              </button>
            )}

            <button
              type="button"
              className={`lyric-glyph-btn ${queueOpen ? 'is-active' : ''}`}
              onClick={() => setQueueOpen((prev) => !prev)}
              data-tooltip="播放列表"
              aria-label="播放列表"
            >
              <ListMusic size={16} strokeWidth={1.65} />
            </button>

            <div className="volume-control">
              <button
                type="button"
                className="transport-btn volume-btn"
                onClick={onToggleMute}
                data-tooltip={muted ? '取消静音' : '静音'}
                aria-label={muted ? '取消静音' : '静音'}
              >
                {muted || volume <= 0.005 ? (
                  <VolumeX size={16} strokeWidth={1.65} />
                ) : (
                  <Volume2 size={16} strokeWidth={1.65} />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={100}
                value={muted ? 0 : Math.round(volume * 100)}
                onChange={(e) => onVolumeChange(Number(e.target.value) / 100)}
                className="volume-range"
                aria-label="音量"
              />
            </div>
          </div>
        </div>
      </footer>

      {queueOpen && (
        <aside className="queue-drawer">
          <div className="queue-drawer-header">
            <div>
              <div className="queue-drawer-title">播放队列</div>
              <div className="queue-drawer-count">{queue.length} 首歌曲</div>
            </div>
            <button
              type="button"
              className="win-btn queue-collapse-btn"
              onClick={() => setQueueOpen(false)}
              title="收起播放队列"
              aria-label="收起播放队列"
            >
              <ChevronRight size={17} strokeWidth={1.75} />
            </button>
          </div>

          <div className="queue-drawer-list">
            {queue.length === 0 ? (
              <div className="stage-empty" style={{ minHeight: 120 }}>
                <span>播放队列为空</span>
              </div>
            ) : (
              queue.map((item) => {
                const active = currentTrack?.uid === item.uid
                return (
                  <div
                    key={item.uid}
                    className={`queue-item ${active ? 'is-active' : ''}`}
                    onClick={() => onSelectQueueTrack(item)}
                  >
                    <div className="queue-item-info">
                      <div className="queue-item-title">{item.title}</div>
                      <div className="queue-item-artist">{item.artists.join(' / ')}</div>
                    </div>
                    <span className="source-tag">
                      {item.platform === 'netease' ? '网易' : 'QQ'}
                    </span>
                    <button
                      type="button"
                      className="sidebar-mini-action is-danger"
                      onClick={(e) => {
                        e.stopPropagation()
                        onRemoveFromQueue(item.uid)
                      }}
                      title="移出队列"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                )
              })
            )}
          </div>
        </aside>
      )}
    </>
  )
}
