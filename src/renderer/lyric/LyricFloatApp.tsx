import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Lock,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Unlock,
  X
} from 'lucide-react'
import type {
  DesktopLyricConfig,
  LyricWord,
  PlaybackSyncState
} from '../../shared/types'

const DEFAULT_CONFIG: DesktopLyricConfig = {
  visible: true,
  locked: false,
  fontSize: 26,
  dualLine: true,
  theme: 'moonlight'
}

const FONT_FAMILY =
  "'Noto Serif SC', 'Source Han Serif SC', 'Songti SC', 'STSong', 'SimSun', serif"
const PRIMARY_WEIGHT = 580
const PRIMARY_LETTER_SPACING = 0.06
const SECONDARY_WEIGHT = 450
const SECONDARY_LETTER_SPACING = 0.04
const PRIMARY_BASE_SIZE = 26
const SECONDARY_BASE_SIZE = 14
const PRIMARY_MIN_SIZE = 12
const SECONDARY_MIN_SIZE = 10
const UNSUNG_ALPHA = 0.65
const SUNG_ALPHA = 0.96
const SUBTLE_DARK_SHADOW = '0 1px 4px rgba(0, 0, 0, 0.85), 0 2px 12px rgba(0, 0, 0, 0.52)'

type SweepMode = 'cover' | 'champagne' | 'ice' | 'white'

const SWEEP_STORAGE_KEY = 'nocturne.lyric.sweepColor'
const PRESET_COLORS: Record<Exclude<SweepMode, 'cover'>, string> = {
  champagne: '#DECBB2',
  ice: '#B2C6DA',
  white: '#E6E6EA'
}
const COLOR_MODES: Array<{ id: SweepMode; label: string }> = [
  { id: 'cover', label: '封面流光（动态取色）' },
  { id: 'champagne', label: '香槟暖金' },
  { id: 'ice', label: '冰雾蓝' },
  { id: 'white', label: '极简纯白' }
]

interface FitResult {
  size: number
  wrap: boolean
}

interface Rgb {
  r: number
  g: number
  b: number
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function parseHexColor(hex: string): Rgb | null {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex || '')
  if (!match) return null
  const n = parseInt(match[1], 16)
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 }
}

function rgbToHex(rgb: Rgb): string {
  return (
    '#' +
    [rgb.r, rgb.g, rgb.b]
      .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'))
      .join('')
  )
}

function measureTextWidth(
  text: string,
  sizePx: number,
  weight: number,
  letterSpacingEm: number
): number {
  const span = document.createElement('span')
  span.style.position = 'absolute'
  span.style.left = '-99999px'
  span.style.top = '0'
  span.style.visibility = 'hidden'
  span.style.whiteSpace = 'pre'
  span.style.fontFamily = FONT_FAMILY
  span.style.fontSize = `${sizePx}px`
  span.style.fontWeight = String(weight)
  span.style.fontVariationSettings = `'wght' ${weight}`
  span.style.letterSpacing = `${letterSpacingEm}em`
  span.style.width = 'auto'
  span.textContent = text
  document.body.appendChild(span)
  const width = span.getBoundingClientRect().width
  span.remove()
  return width
}

function fitText(
  text: string,
  baseSize: number,
  minSize: number,
  maxWidth: number,
  weight: number,
  letterSpacingEm: number
): FitResult {
  if (!text) return { size: baseSize, wrap: false }
  let size = Math.max(minSize, Math.min(baseSize, 64))
  while (size > minSize && measureTextWidth(text, size, weight, letterSpacingEm) > maxWidth) {
    size -= 1
  }
  const fits = measureTextWidth(text, size, weight, letterSpacingEm) <= maxWidth
  return { size, wrap: !fits }
}

function computeWordRatio(word: LyricWord, timeMs: number): number {
  const dur = Math.max(word.durationMs, 1)
  const elapsed = timeMs - word.startMs
  if (elapsed <= 0) return 0
  if (elapsed >= dur) return 1
  return elapsed / dur
}

function loadSweepMode(): SweepMode {
  try {
    const stored = window.localStorage.getItem(SWEEP_STORAGE_KEY)
    if (stored === 'cover' || stored === 'champagne' || stored === 'ice' || stored === 'white') {
      return stored
    }
  } catch {
    // localStorage unavailable
  }
  return 'cover'
}

export const LyricFloatApp: React.FC = () => {
  const [cfg, setCfg] = useState<DesktopLyricConfig>(DEFAULT_CONFIG)
  const [playback, setPlayback] = useState<PlaybackSyncState | null>(null)
  const [isToolbarHovered, setIsToolbarHovered] = useState<boolean>(false)
  const [viewportW, setViewportW] = useState<number>(
    typeof window !== 'undefined' ? window.innerWidth : 900
  )
  const [fit, setFit] = useState<FitResult>({ size: PRIMARY_BASE_SIZE, wrap: false })
  const [secondaryFit, setSecondaryFit] = useState<FitResult>({
    size: SECONDARY_BASE_SIZE,
    wrap: false
  })
  const [sweepMode, setSweepMode] = useState<SweepMode>(loadSweepMode)
  const [coverColor, setCoverColor] = useState<string>('#D6C8BA')
  const [highlightColor, setHighlightColor] = useState<string>('#D6C8BA')
  const [unlockHover, setUnlockHover] = useState<boolean>(false)

  const timeAnchorRef = useRef<{ baseMs: number; stamp: number }>({
    baseMs: 0,
    stamp: typeof performance !== 'undefined' ? performance.now() : 0
  })
  const stageRef = useRef<HTMLElement | null>(null)
  const captionRef = useRef<HTMLDivElement | null>(null)
  const charRefs = useRef<Array<HTMLSpanElement | null>>([])
  const highlightRef = useRef<string>('#D6C8BA')
  const highlightRgbRef = useRef<Rgb>({ r: 214, g: 200, b: 186 })
  const coverColorCacheRef = useRef<Record<string, string>>({})

  // Initial config fetch + IPC listeners
  useEffect(() => {
    const api = window.nocturne
    if (!api) return

    let disposed = false

    api
      .getDesktopLyricConfig()
      .then((initialCfg) => {
        if (disposed || !initialCfg) return
        setCfg(initialCfg)
        void api.setLyricWindowMouseIgnore(Boolean(initialCfg.locked))
      })
      .catch(() => {
        // Ignore transient startup IPC race
      })

    const unsubConfig = api.onDesktopLyricConfig((nextCfg) => {
      setCfg(nextCfg)
      if (nextCfg.locked) setUnlockHover(false)
      void api.setLyricWindowMouseIgnore(Boolean(nextCfg.locked))
    })

    const unsubPlayback = api.onPlaybackState((state) => {
      timeAnchorRef.current = {
        baseMs: state.currentTimeMs,
        stamp: performance.now()
      }
      // Only trigger React state update when track, play state, or lyric line actually changes
      setPlayback((prev) => {
        if (
          prev &&
          prev.isPlaying === state.isPlaying &&
          prev.track?.uid === state.track?.uid &&
          prev.currentLine?.timeMs === state.currentLine?.timeMs &&
          prev.currentLine?.text === state.currentLine?.text &&
          prev.nextLine?.timeMs === state.nextLine?.timeMs
        ) {
          return prev
        }
        return state
      })
    })

    return () => {
      disposed = true
      unsubConfig()
      unsubPlayback()
    }
  }, [])

  useEffect(() => {
    const onResize = () => setViewportW(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const currentLine = playback?.currentLine ?? null
  const nextLine = playback?.nextLine ?? null
  const isPlaying = Boolean(playback?.isPlaying)
  const hasWordTiming = Boolean(currentLine?.words && currentLine.words.length > 0)

  const charTimings = useMemo(() => {
    charRefs.current = []
    if (!currentLine) return [] as Array<{ ch: string; startMs: number; durMs: number }>
    if (hasWordTiming && currentLine.words) {
      const list: Array<{ ch: string; startMs: number; durMs: number }> = []
      for (const word of currentLine.words) {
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
    const chars = Array.from(currentLine.text || '···')
    const total = chars.length || 1
    const start = currentLine.timeMs ?? 0
    const end =
      nextLine?.timeMs ??
      start + (currentLine.durationMs && currentLine.durationMs > 0 ? currentLine.durationMs : 4200)
    const lineDur = Math.max(300, end - start)
    const perChar = lineDur / total
    return chars.map((ch, ci) => ({
      ch,
      startMs: start + ci * perChar,
      durMs: perChar
    }))
  }, [currentLine, nextLine, hasWordTiming])

  const paintFloatSweep = useCallback(
    (timeMs: number) => {
      const base = highlightRgbRef.current
      // Gently lift cover tint toward warm bright white so desktop lyrics stay crisp on any wallpaper
      const sungR = Math.min(255, Math.round(base.r * 0.72 + 252 * 0.28))
      const sungG = Math.min(255, Math.round(base.g * 0.72 + 250 * 0.28))
      const sungB = Math.min(255, Math.round(base.b * 0.72 + 247 * 0.28))
      for (let i = 0; i < charTimings.length; i++) {
        const el = charRefs.current[i]
        if (!el) continue
        const t = charTimings[i]
        const f = clamp01((timeMs - t.startMs) / t.durMs)
        const alpha = UNSUNG_ALPHA + (SUNG_ALPHA - UNSUNG_ALPHA) * f
        const r = Math.round(246 + (sungR - 246) * f)
        const g = Math.round(246 + (sungG - 246) * f)
        const b = Math.round(248 + (sungB - 248) * f)
        const color = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`
        el.style.color = color
        el.style.webkitTextFillColor = color
        el.style.textShadow = SUBTLE_DARK_SHADOW
      }
    },
    [charTimings]
  )

  useEffect(() => {
    highlightRgbRef.current = parseHexColor(highlightColor) ?? { r: 255, g: 255, b: 255 }
    paintFloatSweep(timeAnchorRef.current.baseMs)
  }, [highlightColor, paintFloatSweep])

  // Zero-React-render 60fps interpolation directly updating character DOM nodes
  useEffect(() => {
    if (!cfg.visible || !isPlaying || charTimings.length === 0) {
      paintFloatSweep(timeAnchorRef.current.baseMs)
      return
    }
    let rafId = 0
    const tick = () => {
      const delta = Math.min(420, Math.max(0, performance.now() - timeAnchorRef.current.stamp))
      paintFloatSweep(timeAnchorRef.current.baseMs + delta)
      rafId = window.requestAnimationFrame(tick)
    }
    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
  }, [cfg.visible, isPlaying, charTimings, paintFloatSweep])

  // Locked mode: the lyric window is click-through, so ask the native poller whether
  // the global cursor is over the lyric text (or in the 36px band above it).
  useEffect(() => {
    if (!cfg.visible || !cfg.locked) {
      setUnlockHover(false)
      return
    }
    let cancelled = false
    const poll = () => {
      const el = captionRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const query =
        'x=' + rect.left + '&y=' + rect.top + '&w=' + rect.width + '&h=' + rect.height
      fetch('/api/lyric/lock-proximity?' + query, { cache: 'no-store' })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (!cancelled && data) setUnlockHover(Boolean(data.hover))
        })
        .catch(() => {
          // Keep the last hover state on transient fetch errors
        })
    }
    poll()
    const timer = window.setInterval(poll, 100)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [cfg.visible, cfg.locked])

  // Cover colors: always fetch the dynamic accent for the current track's artwork
  const coverUrl = playback?.track?.coverUrl ?? ''
  useEffect(() => {
    if (!coverUrl) {
      setCoverColor('#FFFFFF')
      return
    }
    const cached = coverColorCacheRef.current[coverUrl]
    if (cached) {
      setCoverColor(cached)
      return
    }
    let cancelled = false
    fetch('/api/lyric/cover-color?url=' + encodeURIComponent(coverUrl), { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return
        const color =
          data && /^#[0-9a-fA-F]{6}$/.test(String(data.color || ''))
            ? String(data.color).toUpperCase()
            : '#FFFFFF'
        coverColorCacheRef.current[coverUrl] = color
        setCoverColor(color)
      })
      .catch(() => {
        if (!cancelled) setCoverColor('#FFFFFF')
      })
    return () => {
      cancelled = true
    }
  }, [coverUrl])

  const targetColor =
    sweepMode === 'cover' ? coverColor : PRESET_COLORS[sweepMode as Exclude<SweepMode, 'cover'>]

  // Smoothly cross-fade the highlight color when the track or palette changes
  useEffect(() => {
    const fromRgb = parseHexColor(highlightRef.current)
    const toRgb = parseHexColor(targetColor)
    if (!fromRgb || !toRgb) return
    if (highlightRef.current.toLowerCase() === targetColor.toLowerCase()) return
    let rafId = 0
    const started = performance.now()
    const tick = (now: number) => {
      const progress = clamp01((now - started) / 1500)
      const eased = 1 - Math.pow(1 - progress, 3)
      const rgb: Rgb = {
        r: fromRgb.r + (toRgb.r - fromRgb.r) * eased,
        g: fromRgb.g + (toRgb.g - fromRgb.g) * eased,
        b: fromRgb.b + (toRgb.b - fromRgb.b) * eased
      }
      const hex = rgbToHex(rgb)
      highlightRef.current = hex
      setHighlightColor(hex)
      if (progress < 1) rafId = window.requestAnimationFrame(tick)
    }
    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
  }, [targetColor])

  const updateConfig = useCallback(async (patch: Partial<DesktopLyricConfig>) => {
    setCfg((prev) => ({ ...prev, ...patch }))
    if (window.nocturne) {
      try {
        const updated = await window.nocturne.updateDesktopLyricConfig(patch)
        if (updated) setCfg(updated)
      } catch {
        // Keep optimistic UI update
      }
    }
  }, [])

  const handleAdjustFontSize = useCallback(
    (delta: number) => {
      const nextSize = Math.min(44, Math.max(18, cfg.fontSize + delta))
      void updateConfig({ fontSize: nextSize })
    },
    [cfg.fontSize, updateConfig]
  )

  const handleLockWindow = useCallback(async () => {
    setIsToolbarHovered(false)
    await updateConfig({ locked: true })
    await window.nocturne?.setLyricWindowMouseIgnore(true)
  }, [updateConfig])

  const handleUnlockFromCircle = useCallback(async () => {
    setUnlockHover(false)
    await window.nocturne?.setLyricWindowMouseIgnore(false)
    await updateConfig({ locked: false })
  }, [updateConfig])

  const selectSweepMode = useCallback((mode: SweepMode) => {
    setSweepMode(mode)
    try {
      window.localStorage.setItem(SWEEP_STORAGE_KEY, mode)
    } catch {
      // localStorage unavailable
    }
  }, [])

  const secondaryInfo = useMemo(() => {
    if (!cfg.dualLine) return null
    if (!playback?.track) return null
    if (currentLine?.translation && currentLine.translation.trim()) {
      return { text: currentLine.translation.trim(), isPreview: false }
    }
    if (nextLine?.text && nextLine.text.trim()) {
      return { text: nextLine.text.trim(), isPreview: true }
    }
    if (playback.track.artists.length > 0) {
      return { text: `${playback.track.artists.join(' / ')}`, isPreview: true }
    }
    return null
  }, [cfg.dualLine, currentLine?.translation, nextLine?.text, playback?.track])

  const primaryText = useMemo(() => {
    if (!playback?.track) return 'Nocturne'
    if (!currentLine) {
      return `${playback.track.title} — ${playback.track.artists.join(' / ')}`
    }
    if (currentLine.words && currentLine.words.length > 0) {
      return currentLine.words.map((word) => word.text).join('')
    }
    return currentLine.text || '···'
  }, [playback?.track, currentLine])

  const secondaryText = secondaryInfo?.text ?? ''

  // Auto-fit long lines: shrink first, wrap only as a last resort
  useLayoutEffect(() => {
    if (!cfg.visible) return
    const stage = stageRef.current
    const maxWidth = Math.max(160, (stage?.clientWidth ?? window.innerWidth) - 40)
    const primary = fitText(
      primaryText,
      cfg.fontSize,
      PRIMARY_MIN_SIZE,
      maxWidth,
      PRIMARY_WEIGHT,
      PRIMARY_LETTER_SPACING
    )
    const secondary = fitText(
      secondaryText,
      SECONDARY_BASE_SIZE,
      SECONDARY_MIN_SIZE,
      maxWidth,
      SECONDARY_WEIGHT,
      SECONDARY_LETTER_SPACING
    )
    setFit((prev) => (prev.size === primary.size && prev.wrap === primary.wrap ? prev : primary))
    setSecondaryFit((prev) =>
      prev.size === secondary.size && prev.wrap === secondary.wrap ? prev : secondary
    )
  }, [primaryText, secondaryText, cfg.fontSize, cfg.visible, viewportW])

  if (!cfg.visible) {
    return null
  }

  const renderCurrentText = (): React.ReactNode => {
    if (!playback?.track) {
      return <span className="lf-plain-active">Nocturne</span>
    }
    if (!currentLine) {
      return (
        <span className="lf-plain-active">
          {playback.track.title} — {playback.track.artists.join(' / ')}
        </span>
      )
    }
    return charTimings.map((item, i) => (
      <span
        key={i}
        ref={(el) => {
          charRefs.current[i] = el
        }}
        className="lf-char"
        style={{
          color: `rgba(246, 246, 248, ${UNSUNG_ALPHA})`,
          WebkitTextFillColor: `rgba(246, 246, 248, ${UNSUNG_ALPHA})`,
          textShadow: SUBTLE_DARK_SHADOW
        }}
      >
        {item.ch}
      </span>
    ))
  }

  const lineKey = !playback?.track
    ? 'placeholder'
    : currentLine
      ? `${playback.track.uid}-${currentLine.timeMs}`
      : `${playback.track.uid}-${primaryText}`

  return (
    <div
      className={`lf-shell lf-theme-${cfg.theme} ${
        cfg.locked ? 'is-locked' : 'is-unlocked'
      } ${isToolbarHovered ? 'is-hovered' : ''}`}
      onMouseEnter={() => {
        if (!cfg.locked) setIsToolbarHovered(true)
      }}
      onMouseLeave={() => {
        if (!cfg.locked) setIsToolbarHovered(false)
      }}
    >
      {/* Unlocked: compact capsule toolbar that fades in on hover */}
      {!cfg.locked ? (
        <header className="lf-toolbar">
          <button
            type="button"
            className="lf-btn"
            onClick={() => window.nocturne?.sendLyricControl('prev')}
            title="上一首"
          >
            <SkipBack size={13} strokeWidth={1.8} />
          </button>

          <button
            type="button"
            className="lf-btn"
            onClick={() => window.nocturne?.sendLyricControl('togglePlay')}
            title={isPlaying ? '暂停' : '播放'}
          >
            {isPlaying ? (
              <Pause size={13} strokeWidth={1.9} />
            ) : (
              <Play size={13} strokeWidth={1.9} />
            )}
          </button>

          <button
            type="button"
            className="lf-btn"
            onClick={() => window.nocturne?.sendLyricControl('next')}
            title="下一首"
          >
            <SkipForward size={13} strokeWidth={1.8} />
          </button>

          <span className="lf-divider" />

          <button
            type="button"
            className="lf-btn"
            onClick={() => handleAdjustFontSize(-2)}
            title="缩小字号"
          >
            A-
          </button>

          <button
            type="button"
            className="lf-btn"
            onClick={() => handleAdjustFontSize(2)}
            title="放大字号"
          >
            A+
          </button>

          <span className="lf-divider" />

          <div className="lf-swatches" role="group" aria-label="歌词配色">
            {COLOR_MODES.map((mode) => (
              <button
                key={mode.id}
                type="button"
                className={`lf-swatch ${sweepMode === mode.id ? 'is-active' : ''}`}
                style={{
                  backgroundColor:
                    mode.id === 'cover' ? coverColor : PRESET_COLORS[mode.id as Exclude<SweepMode, 'cover'>]
                }}
                onClick={() => selectSweepMode(mode.id)}
                title={mode.label}
                aria-label={mode.label}
                aria-pressed={sweepMode === mode.id}
              />
            ))}
          </div>

          <span className="lf-divider" />

          <button
            type="button"
            className="lf-btn"
            onClick={() => void handleLockWindow()}
            title="锁定并开启鼠标穿透"
          >
            <Lock size={12} strokeWidth={1.9} />
          </button>

          <button
            type="button"
            className="lf-btn"
            onClick={() => void updateConfig({ visible: false })}
            title="关闭桌面歌词"
          >
            <X size={13} strokeWidth={1.9} />
          </button>
        </header>
      ) : (
        /* Locked: only the tiny circular unlock button is interactive (native poller handles clicks) */
        <button
          type="button"
          className={`lf-unlock-btn ${unlockHover ? 'is-visible' : ''}`}
          onClick={() => void handleUnlockFromCircle()}
          title="解锁桌面歌词"
        >
          <Unlock size={12} strokeWidth={2} />
        </button>
      )}

      {/* Full-transparent lyric stage: pure text only */}
      <main className="lf-stage" ref={stageRef}>
        <div className="lf-caption" ref={captionRef}>
          <div
            className={`lf-line-primary ${fit.wrap ? 'is-wrap' : ''}`}
            style={{ fontSize: `${fit.size}px` }}
          >
            <span className="lf-line-run" key={lineKey}>
              {renderCurrentText()}
            </span>
          </div>

          {cfg.dualLine && secondaryInfo && (
            <div
              className={`lf-line-secondary ${
                secondaryInfo.isPreview ? 'is-next-preview' : ''
              } ${secondaryFit.wrap ? 'is-wrap' : ''}`}
              style={{ fontSize: `${secondaryFit.size}px` }}
            >
              {secondaryInfo.text}
            </div>
          )}
        </div>
      </main>
    </div>
  )
}
