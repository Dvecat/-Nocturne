import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Disc, Pause, Play, SkipBack, SkipForward } from 'lucide-react'
import type { ImmersiveLyricsProps, LyricLine } from '../../../shared/types'
import { findActiveLineIndex } from '../../../shared/lyricsParser'

interface CharTiming {
  ch: string
  startMs: number
  durMs: number
}

function clamp01(n: number): number {
  return n <= 0 ? 0 : n >= 1 ? 1 : n
}

function buildCharTimings(line: LyricLine, fallbackEndMs: number): CharTiming[] {
  if (line.words && line.words.length > 0) {
    const list: CharTiming[] = []
    for (const word of line.words) {
      const chars = Array.from(word.text)
      const total = chars.length || 1
      const perChar = Math.max(1, word.durationMs) / total
      for (let ci = 0; ci < chars.length; ci++) {
        list.push({
          ch: chars[ci],
          startMs: word.startMs + ci * perChar,
          durMs: perChar
        })
      }
    }
    return list
  }
  const chars = Array.from(line.text || '···')
  const total = chars.length || 1
  const lineDur = Math.max(300, line.durationMs || fallbackEndMs - line.timeMs)
  const perChar = lineDur / total
  return chars.map((ch, ci) => ({
    ch,
    startMs: line.timeMs + ci * perChar,
    durMs: perChar
  }))
}

function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '00:00'
  const total = Math.floor(ms / 1000)
  const min = Math.floor(total / 60)
  const sec = total % 60
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

export const ImmersiveLyrics: React.FC<ImmersiveLyricsProps> = ({
  open,
  onClose,
  track,
  resolved,
  lyrics,
  currentTimeMs,
  durationMs,
  isPlaying,
  onSeek,
  onTogglePlay,
  onPrev,
  onNext,
  onOpenSourcePicker,
  onSearchArtist
}) => {
  const [showTranslation, setShowTranslation] = useState(true)
  const [mounted, setMounted] = useState(open)
  const lineRefs = useRef<Array<HTMLDivElement | null>>([])
  const charRefs = useRef<Array<HTMLSpanElement | null>>([])
  const userScrollingRef = useRef(false)
  const reboundTimerRef = useRef<number | null>(null)
  const activeIndexRef = useRef(-1)
  const anchorTimeRef = useRef(currentTimeMs)
  const anchorPerfRef = useRef(performance.now())

  const coverUrl = track?.coverUrl || ''
  const [bg, setBg] = useState<{ current: string; prev: string }>({
    current: coverUrl,
    prev: ''
  })
  useEffect(() => {
    setBg((s) => (s.current === coverUrl ? s : { current: coverUrl, prev: s.current }))
  }, [coverUrl])

  useEffect(() => {
    if (open) {
      setMounted(true)
      return
    }
    const timer = window.setTimeout(() => setMounted(false), 240)
    return () => window.clearTimeout(timer)
  }, [open])

  const lines = lyrics?.lines ?? []
  const activeIndex = findActiveLineIndex(lines, currentTimeMs)
  activeIndexRef.current = activeIndex
  const hasTranslation = lines.some((line) => Boolean(line.translation && line.translation.trim()))
  const effectiveDuration = durationMs > 0 ? durationMs : track?.durationMs ?? 0
  const progressPercent =
    effectiveDuration > 0
      ? Math.max(0, Math.min(100, (currentTimeMs / effectiveDuration) * 100))
      : 0

  const activeLine = activeIndex >= 0 ? lines[activeIndex] : null
  const nextLineTimeMs =
    activeIndex >= 0 && lines[activeIndex + 1]
      ? lines[activeIndex + 1].timeMs
      : effectiveDuration || (activeLine ? activeLine.timeMs + 4000 : 4000)

  const activeCharTimings = useMemo<CharTiming[]>(() => {
    charRefs.current = []
    if (!activeLine) return []
    return buildCharTimings(activeLine, nextLineTimeMs)
  }, [activeLine, nextLineTimeMs])

  const paintSweepAt = useCallback(
    (timeMs: number): void => {
      for (let i = 0; i < activeCharTimings.length; i++) {
        const el = charRefs.current[i]
        if (!el) continue
        const t = activeCharTimings[i]
        const f = clamp01((timeMs - t.startMs) / t.durMs)
        const alpha = 0.28 + 0.66 * f
        if (f <= 0.01) {
          el.style.color = 'rgba(244, 244, 246, 0.28)'
        } else {
          const mixPct = Math.round(36 * f)
          el.style.color = `color-mix(in srgb, var(--cover-accent, #D6C8BA) ${mixPct}%, rgba(244, 244, 246, ${alpha.toFixed(3)}))`
        }
        el.style.textShadow = 'none'
      }
    },
    [activeCharTimings]
  )

  useEffect(() => {
    anchorTimeRef.current = currentTimeMs
    anchorPerfRef.current = performance.now()
    if (open) paintSweepAt(currentTimeMs)
  }, [currentTimeMs, open, paintSweepAt])

  // Zero-React-render 60fps karaoke sweep directly writing DOM styles
  useEffect(() => {
    if (!open || !isPlaying || activeCharTimings.length === 0) return
    let rafId = 0
    const tick = (now: number) => {
      const elapsed = Math.max(0, now - anchorPerfRef.current)
      paintSweepAt(anchorTimeRef.current + Math.min(elapsed, 650))
      rafId = window.requestAnimationFrame(tick)
    }
    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
  }, [open, isPlaying, activeCharTimings, paintSweepAt])

  const scrollToActiveLine = (behavior: ScrollBehavior = 'smooth'): void => {
    const idx = activeIndexRef.current
    if (idx < 0) return
    const el = lineRefs.current[idx]
    if (el) {
      el.scrollIntoView({ block: 'center', behavior })
    }
  }

  const handleUserScrollActivity = (): void => {
    userScrollingRef.current = true
    if (reboundTimerRef.current !== null) {
      window.clearTimeout(reboundTimerRef.current)
    }
    reboundTimerRef.current = window.setTimeout(() => {
      userScrollingRef.current = false
      scrollToActiveLine('smooth')
    }, 2400)
  }

  useEffect(() => {
    return () => {
      if (reboundTimerRef.current !== null) {
        window.clearTimeout(reboundTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!open) return
    userScrollingRef.current = false
    const raf = window.requestAnimationFrame(() => scrollToActiveLine('smooth'))
    return () => window.cancelAnimationFrame(raf)
  }, [open, track?.uid])

  useEffect(() => {
    if (!open || activeIndex < 0 || userScrollingRef.current) return
    scrollToActiveLine('smooth')
  }, [activeIndex, open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!mounted) return null

  const handleProgressClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    if (effectiveDuration <= 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
    onSeek(Math.round(ratio * effectiveDuration))
  }

  const renderActiveLineSweep = (): React.ReactNode => {
    return activeCharTimings.map((item, i) => (
      <span
        key={i}
        ref={(el) => {
          charRefs.current[i] = el
        }}
        className="il-char"
        style={{ color: 'rgba(244, 244, 246, 0.28)' }}
      >
        {item.ch}
      </span>
    ))
  }

  return (
    <div
      className={`il-overlay ${open ? 'is-open' : 'is-closing'}`}
      role="dialog"
      aria-label="歌词"
    >
      <div className="il-bg" aria-hidden="true">
        {bg.prev && bg.prev !== bg.current && (
          <div key={`prev-${bg.prev}`} className="il-bg-group is-prev">
            <img
              className="il-bg-img il-bg-img--base"
              src={bg.prev}
              alt=""
              draggable={false}
            />
            <img
              className="il-bg-img il-bg-img--top"
              src={bg.prev}
              alt=""
              draggable={false}
            />
          </div>
        )}
        {bg.current && (
          <div key={`cur-${bg.current}`} className="il-bg-group is-cur">
            <img
              className="il-bg-img il-bg-img--base"
              src={bg.current}
              alt=""
              draggable={false}
            />
            <img
              className="il-bg-img il-bg-img--top"
              src={bg.current}
              alt=""
              draggable={false}
            />
          </div>
        )}
        <div className="il-bg-vignette" />
      </div>

      <div className="il-drag-bar" aria-hidden="true" />

      <header className="il-header">
        <div className="il-header-actions">
          {hasTranslation && (
            <button
              type="button"
              className={`il-btn ${showTranslation ? 'is-active' : ''}`}
              onClick={() => setShowTranslation((prev) => !prev)}
              title="翻译"
            >
              译
            </button>
          )}
          <button
            type="button"
            className="il-btn il-collapse-btn"
            onClick={onClose}
            title="收起歌词"
          >
            <ChevronDown size={16} />
            <span>收起</span>
          </button>
        </div>
      </header>

      <div className="il-body">
        <aside className="il-left">
          <div className="il-cover">
            {track?.coverUrl ? (
              <img src={track.coverUrl} alt="" />
            ) : (
              <Disc size={52} />
            )}
          </div>
          <div className="il-meta">
            <div className="il-track-title">{track ? track.title : '未播放'}</div>
            <div className="il-artist">
              {track
                ? track.artists.map((artist, idx) => (
                    <React.Fragment key={`${artist}-${idx}`}>
                      {idx > 0 && <span className="il-artist-sep"> / </span>}
                      <button
                        type="button"
                        className="il-artist-link"
                        onClick={() => onSearchArtist(artist)}
                        title={`查看 ${artist} 的歌曲`}
                      >
                        {artist}
                      </button>
                    </React.Fragment>
                  ))
                : null}
            </div>
            <div className="il-album">{track?.album || ''}</div>
            {track && (
              <button
                type="button"
                className="il-source"
                onClick={() => onOpenSourcePicker(track)}
                title="切换音源"
              >
                {resolved?.isFallback && resolved.actualPlatform !== track.platform
                  ? `${track.platform === 'netease' ? '网易' : 'QQ'} → ${
                      resolved.actualPlatform === 'netease' ? '网易' : 'QQ'
                    } · 异源补位`
                  : track.platform === 'netease'
                    ? '网易'
                    : 'QQ'}
                {resolved?.qualityLabel ? ` · ${resolved.qualityLabel}` : ''}
              </button>
            )}
          </div>

          <div className="il-progress" onClick={handleProgressClick}>
            <div className="il-progress-track">
              <div
                className="il-progress-fill"
                style={{ width: `${progressPercent.toFixed(2)}%` }}
              />
            </div>
          </div>
          <div className="il-times">
            <span>{formatTime(currentTimeMs)}</span>
            <span>{formatTime(effectiveDuration)}</span>
          </div>

          <div className="il-controls">
            <button
              type="button"
              className="il-ctrl-btn"
              onClick={onPrev}
              disabled={!track}
              title="上一首"
            >
              <SkipBack size={18} />
            </button>
            <button
              type="button"
              className="il-play-btn"
              onClick={onTogglePlay}
              disabled={!track}
              title={isPlaying ? '暂停' : '播放'}
            >
              {isPlaying ? (
                <Pause size={16} fill="currentColor" />
              ) : (
                <Play size={16} fill="currentColor" style={{ marginLeft: 2 }} />
              )}
            </button>
            <button
              type="button"
              className="il-ctrl-btn"
              onClick={onNext}
              disabled={!track}
              title="下一首"
            >
              <SkipForward size={18} />
            </button>
          </div>
        </aside>

        <section
          className="il-lyrics"
          onWheel={handleUserScrollActivity}
          onTouchMove={handleUserScrollActivity}
          onPointerDown={handleUserScrollActivity}
        >
          {lines.length === 0 ? (
            <div className="il-empty">{track ? '暂无歌词' : '未播放'}</div>
          ) : (
            lines.map((line, idx) => {
              const dist = activeIndex >= 0 ? Math.min(4, Math.abs(idx - activeIndex)) : 1
              const isActive = idx === activeIndex
              return (
                <div
                  key={`${line.timeMs}-${idx}`}
                  ref={(el) => {
                    lineRefs.current[idx] = el
                  }}
                  data-dist={dist}
                  className={`il-line ${isActive ? 'is-active' : ''} ${
                    dist > 2 ? 'is-far' : ''
                  }`}
                  onClick={() => onSeek(Math.max(0, line.timeMs))}
                >
                  <div className="il-line-text">
                    {isActive ? renderActiveLineSweep() : line.text || '···'}
                  </div>
                  {showTranslation && line.translation && (
                    <div className="il-line-translation">{line.translation}</div>
                  )}
                </div>
              )
            })
          )}
        </section>
      </div>
    </div>
  )
}
