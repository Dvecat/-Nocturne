import type { LyricLine, LyricPayload, LyricWord, PlatformId } from './types'

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'"
}

function decodeEntities(input: string): string {
  if (!input) return ''
  return input
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : _
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : _
    })
    .replace(/&(amp|lt|gt|quot|apos);/g, (m) => HTML_ENTITIES[m] ?? m)
}

function extractQrcXmlContent(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.includes('LyricContent=')) {
    return trimmed
  }
  const match =
    trimmed.match(/LyricContent="([\s\S]*?)"\s*\/?>/) ??
    trimmed.match(/LyricContent='([\s\S]*?)'\s*\/?>/)
  if (!match?.[1]) {
    return trimmed
  }
  return decodeEntities(match[1])
}

interface RawTimedLine {
  timeMs: number
  durationMs?: number
  text: string
  words?: LyricWord[]
}

function parseYrcLines(yrcRaw: string): RawTimedLine[] {
  const result: RawTimedLine[] = []
  const rawLines = yrcRaw.split(/\r?\n/)

  for (const rawLine of rawLines) {
    const line = rawLine.trim()
    if (!line) continue

    // NetEase YRC JSON metadata header lines: {"t":0,"c":[{"tx":"作词 : "},{"tx":"..."}]}
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed = JSON.parse(line) as {
          t?: number
          c?: Array<{ tx?: string }>
        }
        if (typeof parsed.t === 'number' && Array.isArray(parsed.c)) {
          const text = decodeEntities(parsed.c.map((seg) => seg.tx ?? '').join('')).trim()
          if (text) {
            result.push({
              timeMs: Math.max(0, Math.round(parsed.t)),
              text
            })
          }
        }
      } catch {
        // Ignore malformed JSON metadata line
      }
      continue
    }

    const headerMatch = line.match(/^\[(\d+),(\d+)\]([\s\S]*)$/)
    if (!headerMatch) continue

    const lineStartMs = Number.parseInt(headerMatch[1], 10)
    const lineDurMs = Number.parseInt(headerMatch[2], 10)
    const body = headerMatch[3]

    const words: LyricWord[] = []
    const wordRegex = /\((\d+),(\d+)(?:,\d+)?\)([^(]*)/g
    let match: RegExpExecArray | null

    while ((match = wordRegex.exec(body)) !== null) {
      const startMs = Number.parseInt(match[1], 10)
      const durationMs = Number.parseInt(match[2], 10)
      const wordText = decodeEntities(match[3])
      if (wordText.length > 0) {
        words.push({
          startMs: Math.max(0, startMs),
          durationMs: Math.max(0, durationMs),
          text: wordText
        })
      }
    }

    const combinedText =
      words.length > 0
        ? words.map((w) => w.text).join('').trim()
        : decodeEntities(body.replace(/\(\d+,\d+(?:,\d+)?\)/g, '')).trim()

    if (!combinedText) continue

    result.push({
      timeMs: Math.max(0, lineStartMs),
      durationMs: lineDurMs > 0 ? lineDurMs : undefined,
      text: combinedText,
      words: words.length > 0 ? words : undefined
    })
  }

  return result.sort((a, b) => a.timeMs - b.timeMs)
}

function parseQrcLines(qrcRaw: string): RawTimedLine[] {
  const content = extractQrcXmlContent(qrcRaw)
  // If hex-encoded encrypted QRC without brackets, cannot parse plaintext
  if (!content.includes('[')) {
    return []
  }

  const result: RawTimedLine[] = []
  let offsetMs = 0
  const rawLines = content.split(/\r?\n/)

  for (const rawLine of rawLines) {
    const line = rawLine.trim()
    if (!line) continue

    const offsetMatch = line.match(/^\[offset:([+-]?\d+)\]$/i)
    if (offsetMatch) {
      offsetMs = Number.parseInt(offsetMatch[1], 10) || 0
      continue
    }

    // Skip metadata tags like [ti:...], [ar:...], [al:...], [by:...], [kana:...]
    if (/^\[[a-zA-Z]+:[^\]]*\]$/.test(line)) {
      continue
    }

    const headerMatch = line.match(/^\[(\d+),(\d+)\]([\s\S]*)$/)
    if (!headerMatch) continue

    const lineStartMs = Math.max(0, Number.parseInt(headerMatch[1], 10) - offsetMs)
    const lineDurMs = Number.parseInt(headerMatch[2], 10)
    const body = headerMatch[3]

    const words: LyricWord[] = []

    if (body.startsWith('(') && /^\(\d+,\d+/.test(body)) {
      // Fallback if formatted as (start,dur)word
      const yrcStyleRegex = /\((\d+),(\d+)(?:,\d+)?\)([^(]*)/g
      let m: RegExpExecArray | null
      while ((m = yrcStyleRegex.exec(body)) !== null) {
        const wText = decodeEntities(m[3])
        if (wText.length > 0) {
          words.push({
            startMs: Math.max(0, Number.parseInt(m[1], 10) - offsetMs),
            durationMs: Math.max(0, Number.parseInt(m[2], 10)),
            text: wText
          })
        }
      }
    } else {
      // Standard QRC format: 字(wordStartMs,wordDurMs)词(wordStartMs,wordDurMs)
      const qrcWordRegex = /([\s\S]*?)\((\d+),(\d+)\)/g
      let m: RegExpExecArray | null
      while ((m = qrcWordRegex.exec(body)) !== null) {
        const wText = decodeEntities(m[1])
        const wStart = Math.max(0, Number.parseInt(m[2], 10) - offsetMs)
        const wDur = Math.max(0, Number.parseInt(m[3], 10))
        if (wText.length > 0) {
          words.push({
            startMs: wStart,
            durationMs: wDur,
            text: wText
          })
        }
      }
    }

    const combinedText =
      words.length > 0
        ? words.map((w) => w.text).join('').trim()
        : decodeEntities(body.replace(/\(\d+,\d+\)/g, '')).trim()

    if (!combinedText) continue

    result.push({
      timeMs: lineStartMs,
      durationMs: lineDurMs > 0 ? lineDurMs : undefined,
      text: combinedText,
      words: words.length > 0 ? words : undefined
    })
  }

  return result.sort((a, b) => a.timeMs - b.timeMs)
}

function parseStandardLrc(lrcRaw: string): RawTimedLine[] {
  const result: RawTimedLine[] = []
  if (!lrcRaw) return result

  let offsetMs = 0
  const rawLines = lrcRaw.split(/\r?\n/)
  const timeTagRegex = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g

  for (const rawLine of rawLines) {
    const line = rawLine.trim()
    if (!line) continue

    const offsetMatch = line.match(/^\[offset:([+-]?\d+)\]$/i)
    if (offsetMatch) {
      offsetMs = Number.parseInt(offsetMatch[1], 10) || 0
      continue
    }

    // Also handle [startMs,durationMs] plain lines if returned inside lrc/tlyric
    const msTagMatch = line.match(/^\[(\d+),(\d+)\]([\s\S]*)$/)
    if (msTagMatch && !line.slice(0, 12).includes(':')) {
      const tMs = Math.max(0, Number.parseInt(msTagMatch[1], 10) - offsetMs)
      const dMs = Number.parseInt(msTagMatch[2], 10)
      const txt = decodeEntities(msTagMatch[3].replace(/\(\d+,\d+\)/g, '')).trim()
      if (txt && txt !== '//') {
        result.push({
          timeMs: tMs,
          durationMs: dMs > 0 ? dMs : undefined,
          text: txt
        })
      }
      continue
    }

    timeTagRegex.lastIndex = 0
    const timestamps: number[] = []
    let match: RegExpExecArray | null
    let lastTagEnd = 0

    while ((match = timeTagRegex.exec(line)) !== null) {
      const minutes = Number.parseInt(match[1], 10)
      const seconds = Number.parseInt(match[2], 10)
      const fracRaw = match[3] ?? '0'
      let millis = 0
      if (fracRaw.length === 1) {
        millis = Number.parseInt(fracRaw, 10) * 100
      } else if (fracRaw.length === 2) {
        millis = Number.parseInt(fracRaw, 10) * 10
      } else {
        millis = Number.parseInt(fracRaw.slice(0, 3), 10)
      }
      const totalMs = Math.max(0, minutes * 60_000 + seconds * 1000 + millis - offsetMs)
      timestamps.push(totalMs)
      lastTagEnd = match.index + match[0].length
    }

    if (timestamps.length === 0) continue

    const text = decodeEntities(line.slice(lastTagEnd)).trim()
    if (!text || text === '//') continue

    for (const timeMs of timestamps) {
      result.push({ timeMs, text })
    }
  }

  return result.sort((a, b) => a.timeMs - b.timeMs)
}

function tokenizeForSimulatedKaraoke(text: string): string[] {
  const regex =
    /[A-Za-z0-9']+[.,!?;:'")]*\s*|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af][，。！？、；：,.!?;:'"”’）)]*\s*|\S+\s*/g
  const tokens = text.match(regex)
  if (!tokens || tokens.length === 0) {
    return [text]
  }
  return tokens
}

function tokenWeight(token: string): number {
  const trimmed = token.trim()
  if (!trimmed) return 0.3
  if (/^[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(trimmed)) {
    return 1.1
  }
  return Math.max(0.85, Math.min(2.6, trimmed.length * 0.42))
}

function buildSimulatedWords(startMs: number, durationMs: number, text: string): LyricWord[] {
  const tokens = tokenizeForSimulatedKaraoke(text)
  const weights = tokens.map(tokenWeight)
  const totalWeight = weights.reduce((acc, w) => acc + w, 0) || 1
  const safeDuration = Math.max(300, durationMs)

  const words: LyricWord[] = []
  let cursor = startMs

  for (let i = 0; i < tokens.length; i++) {
    const isLast = i === tokens.length - 1
    const rawDur = Math.round((weights[i] / totalWeight) * safeDuration)
    const wordDur = isLast ? Math.max(40, startMs + safeDuration - cursor) : Math.max(40, rawDur)
    words.push({
      startMs: cursor,
      durationMs: wordDur,
      text: tokens[i]
    })
    cursor += wordDur
  }

  return words
}

function alignTranslations(lines: LyricLine[], transLines: RawTimedLine[]): void {
  if (lines.length === 0 || transLines.length === 0) return

  // Build exact lookup first
  const exactMap = new Map<number, string>()
  for (const t of transLines) {
    if (t.text && t.text !== '//') {
      exactMap.set(t.timeMs, t.text)
    }
  }

  const usedIndices = new Set<number>()

  for (const line of lines) {
    const exact = exactMap.get(line.timeMs)
    if (exact && exact !== line.text) {
      line.translation = exact
      continue
    }

    let bestIdx = -1
    let bestDiff = 750 // Max 750ms alignment tolerance

    for (let i = 0; i < transLines.length; i++) {
      if (usedIndices.has(i)) continue
      const candidate = transLines[i]
      if (!candidate.text || candidate.text === '//') continue
      const diff = Math.abs(candidate.timeMs - line.timeMs)
      if (diff <= bestDiff) {
        bestDiff = diff
        bestIdx = i
      }
      if (candidate.timeMs - line.timeMs > 1200) {
        break
      }
    }

    if (bestIdx !== -1) {
      const matchedText = transLines[bestIdx].text
      if (matchedText !== line.text) {
        line.translation = matchedText
        usedIndices.add(bestIdx)
      }
    }
  }
}

export function parseLyricsPayload(opts: {
  lrc?: string
  tlyric?: string
  yrc?: string
  qrc?: string
  platform: PlatformId
  borrowedFromOther?: boolean
}): LyricPayload {
  const { lrc, tlyric, yrc, qrc, platform, borrowedFromOther = false } = opts

  let primaryRaw: RawTimedLine[] = []
  let hasRealWordTiming = false

  if (yrc && yrc.trim().length > 0) {
    const yrcLines = parseYrcLines(yrc)
    if (yrcLines.some((l) => l.words && l.words.length > 0)) {
      primaryRaw = yrcLines
      hasRealWordTiming = true
    }
  }

  if (!hasRealWordTiming && qrc && qrc.trim().length > 0) {
    const qrcLines = parseQrcLines(qrc)
    if (qrcLines.some((l) => l.words && l.words.length > 0)) {
      primaryRaw = qrcLines
      hasRealWordTiming = true
    }
  }

  if (primaryRaw.length === 0 && lrc && lrc.trim().length > 0) {
    primaryRaw = parseStandardLrc(lrc)
  }

  const lines: LyricLine[] = primaryRaw.map((item, idx) => {
    const nextItem = primaryRaw[idx + 1]
    const gapToNext = nextItem ? Math.max(400, nextItem.timeMs - item.timeMs) : 4200
    const computedDuration =
      item.durationMs && item.durationMs > 0
        ? item.durationMs
        : Math.max(500, Math.min(7500, Math.round(gapToNext * 0.92)))

    const words =
      item.words && item.words.length > 0
        ? item.words
        : buildSimulatedWords(item.timeMs, computedDuration, item.text)

    return {
      timeMs: item.timeMs,
      durationMs: computedDuration,
      text: item.text,
      words
    }
  })

  if (tlyric && tlyric.trim().length > 0 && lines.length > 0) {
    const transLines = parseStandardLrc(tlyric)
    alignTranslations(lines, transLines)
  }

  return {
    lines,
    sourcePlatform: platform,
    borrowedFromOther,
    hasWordTiming: hasRealWordTiming
  }
}

export function findActiveLineIndex(lines: LyricLine[], currentTimeMs: number): number {
  if (!lines || lines.length === 0) return -1
  if (currentTimeMs < lines[0].timeMs) return -1

  let low = 0
  let high = lines.length - 1
  let active = -1

  while (low <= high) {
    const mid = (low + high) >>> 1
    if (lines[mid].timeMs <= currentTimeMs) {
      active = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }

  return active
}
