import { parseLyricsPayload } from '../../shared/lyricsParser'
import type {
  AccountStatus,
  AltPlatformMatch,
  FallbackReason,
  LyricPayload,
  PlatformId,
  ResolvedPlayback,
  UnifiedPlaylist,
  UnifiedTrack
} from '../../shared/types'
import {
  getNeteaseAccountStatus,
  getNeteasePlaylistDetail,
  getNeteaseRawLyrics,
  getNeteaseStreamUrl,
  getNeteaseUserPlaylists,
  likeNeteaseTrack,
  manipulateNeteasePlaylistTracks,
  renameNeteasePlaylist,
  searchNeteaseTracks
} from './netease'
import {
  getQQMusicAccountStatus,
  getQQMusicPlaylistDetail,
  getQQMusicRawLyrics,
  getQQMusicStreamUrl,
  getQQMusicUserPlaylists,
  likeQQMusicTrack,
  manipulateQQMusicPlaylistTracks,
  renameQQMusicPlaylist,
  searchQQMusicTracks
} from './qqmusic'

export type CookieProvider = (platform: PlatformId) => Promise<string>

export interface AggregatorStoreAdapter {
  getManualOverride(trackUid: string): UnifiedTrack | undefined
  getAccountPriority(): PlatformId
}

const VARIANT_KEYWORDS_REGEX =
  /\b(live|cover|inst|instrumental|dj|remix|bootleg|karaoke|demo)\b|现场|翻唱|伴奏|纯享版|消音|串烧|电音版|混音版/i

function stripNonVariantAnnotations(title: string): string {
  return title.replace(/[（(【[]([^）)】\]]+)[）)】\]]/g, (full, inner: string) => {
    if (VARIANT_KEYWORDS_REGEX.test(inner)) {
      return ` ${inner} `
    }
    if (
      /电影|电视剧|网剧|动画|插曲|主题曲|片尾曲|片头曲|推广曲|原声|ost|remaster|explicit|album\s*version|single\s*version|deluxe/i.test(
        inner
      )
    ) {
      return ''
    }
    return ` ${inner} `
  })
}

function normalizeSongTitle(title: string): string {
  const cleaned = stripNonVariantAnnotations(title || '').toLowerCase()
  return cleaned
    .replace(/[\s\-_·.,!?;:'"“”‘’《》〈〉、/\\|~`]+/g, '')
    .trim()
}

function extractArtistTokens(artists: string[]): string[] {
  const tokens = new Set<string>()
  for (const raw of artists) {
    if (!raw) continue
    // Split bilingual names like "陈奕迅 (Eason Chan)" or "周杰伦/费玉清"
    const parts = raw
      .toLowerCase()
      .split(/[()（）/、,&+]/)
      .map((p) => p.replace(/[\s\-_·.'’"]+/g, '').trim())
      .filter(Boolean)

    for (const part of parts) {
      tokens.add(part)
    }
  }
  return Array.from(tokens)
}

function artistsOverlap(artistsA: string[], artistsB: string[]): boolean {
  const tokensA = extractArtistTokens(artistsA)
  const tokensB = extractArtistTokens(artistsB)
  if (tokensA.length === 0 || tokensB.length === 0) return false

  for (const a of tokensA) {
    for (const b of tokensB) {
      if (a === b) return true
      if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) {
        return true
      }
    }
  }
  return false
}

function toAltMatch(track: UnifiedTrack): AltPlatformMatch {
  return {
    platform: track.platform,
    id: track.id,
    extraId: track.extraId,
    qualityTag: track.qualityTag,
    playable: track.playable,
    previewOnly: track.previewOnly
  }
}

function trackPlayabilityScore(track: UnifiedTrack, preferredPlatform: PlatformId): number {
  let score = 0
  if (track.playable && !track.previewOnly) {
    score += 100
  } else if (track.playable && track.previewOnly) {
    score += 40
  }
  if (track.platform === preferredPlatform) {
    score += 15
  }
  if (track.qualityTag === 'Hi-Res') {
    score += 8
  } else if (track.qualityTag === 'SQ') {
    score += 6
  } else if (track.qualityTag === 'HQ') {
    score += 4
  }
  if (track.coverUrl) {
    score += 2
  }
  return score
}

function mergeDualTrackLists(
  neteaseList: UnifiedTrack[],
  qqList: UnifiedTrack[],
  preferredPlatform: PlatformId
): UnifiedTrack[] {
  const primaryList = preferredPlatform === 'qqmusic' ? qqList : neteaseList
  const secondaryList = preferredPlatform === 'qqmusic' ? neteaseList : qqList

  const usedSecondary = new Set<number>()
  const merged: UnifiedTrack[] = []

  for (const pTrack of primaryList) {
    const pNormTitle = normalizeSongTitle(pTrack.title)
    let matchedIdx = -1
    let bestDurationDiff = Number.POSITIVE_INFINITY

    for (let j = 0; j < secondaryList.length; j++) {
      if (usedSecondary.has(j)) continue
      const sTrack = secondaryList[j]
      if (!pNormTitle || normalizeSongTitle(sTrack.title) !== pNormTitle) continue
      if (!artistsOverlap(pTrack.artists, sTrack.artists)) continue

      const durDiff =
        pTrack.durationMs > 0 && sTrack.durationMs > 0
          ? Math.abs(pTrack.durationMs - sTrack.durationMs)
          : 0

      if (durDiff <= 4000 && durDiff < bestDurationDiff) {
        bestDurationDiff = durDiff
        matchedIdx = j
      }
    }

    if (matchedIdx !== -1) {
      usedSecondary.add(matchedIdx)
      const sTrack = secondaryList[matchedIdx]
      const pScore = trackPlayabilityScore(pTrack, preferredPlatform)
      const sScore = trackPlayabilityScore(sTrack, preferredPlatform)

      const winner = sScore > pScore ? sTrack : pTrack
      const runnerUp = sScore > pScore ? pTrack : sTrack

      merged.push({
        ...winner,
        coverUrl: winner.coverUrl || runnerUp.coverUrl,
        durationMs: winner.durationMs || runnerUp.durationMs,
        matchedAlt: toAltMatch(runnerUp)
      })
    } else {
      merged.push({ ...pTrack })
    }
  }

  // Append remaining unmatched tracks from the secondary platform interleaved naturally
  for (let j = 0; j < secondaryList.length; j++) {
    if (!usedSecondary.has(j)) {
      merged.push({ ...secondaryList[j] })
    }
  }

  return merged
}

function passesStrictTripleFilter(target: UnifiedTrack, candidate: UnifiedTrack): boolean {
  // 1. Standardized song title must match
  const normTarget = normalizeSongTitle(target.title)
  const normCand = normalizeSongTitle(candidate.title)
  if (!normTarget || normTarget !== normCand) {
    return false
  }

  // 2. Reject Live / Cover / Instrumental / DJ / Remix variants when original title didn't ask for one
  const targetHasVariant = VARIANT_KEYWORDS_REGEX.test(target.title)
  const candHasVariant = VARIANT_KEYWORDS_REGEX.test(candidate.title)
  if (!targetHasVariant && candHasVariant) {
    return false
  }

  // 3. Artist intersection + duration difference <= 3500ms (relaxed if original or candidate durationMs is 0)
  if (!artistsOverlap(target.artists, candidate.artists)) {
    return false
  }

  if (target.durationMs > 0 && candidate.durationMs > 0) {
    if (Math.abs(candidate.durationMs - target.durationMs) > 3500) {
      return false
    }
  }

  return true
}

function containsMostlyCjk(lines: Array<{ text: string }>): boolean {
  const sample = lines
    .slice(0, 15)
    .map((l) => l.text)
    .join('')
  if (!sample) return false
  const cjkMatches = sample.match(/[\u4e00-\u9fff]/g)
  return (cjkMatches?.length ?? 0) >= Math.max(4, Math.floor(sample.length * 0.2))
}

const FEATURED_MOOD_SEEDS = [
  'Radiohead Creep',
  'Ryuichi Sakamoto Merry Christmas Mr. Lawrence',
  '万能青年旅店 杀死那个石家庄人',
  '草东没有派对 山海',
  'Cigarettes After Sex Apocalypse',
  '窦唯 噢乖',
  '陈奕迅 富士山下',
  'Mazzy Star Fade Into You'
]

const STATIC_FALLBACK_MOOD_TRACKS: UnifiedTrack[] = [
  {
    uid: 'netease:185809',
    platform: 'netease',
    id: '185809',
    title: '杀死那个石家庄人',
    artists: ['万能青年旅店'],
    album: '万能青年旅店',
    coverUrl: 'https://p2.music.126.net/6y-UleORITEDbvrOLV0Q8A==/5639395138885805.jpg?param=300y300',
    durationMs: 344000,
    playable: true,
    qualityTag: 'SQ'
  },
  {
    uid: 'netease:411988938',
    platform: 'netease',
    id: '411988938',
    title: '山海',
    artists: ['草东没有派对'],
    album: '丑奴儿',
    coverUrl: 'https://p2.music.126.net/34YW1QtKxJ_3YnX9ZzKhzw==/2946691234868155.jpg?param=300y300',
    durationMs: 251000,
    playable: true,
    qualityTag: 'SQ'
  },
  {
    uid: 'netease:471403427',
    platform: 'netease',
    id: '471403427',
    title: 'Apocalypse',
    artists: ['Cigarettes After Sex'],
    album: 'Cigarettes After Sex',
    coverUrl: 'https://p2.music.126.net/W1k8X6W9p3a6S9z0f2R7nQ==/18908301463110212.jpg?param=300y300',
    durationMs: 290000,
    playable: true,
    qualityTag: 'HQ'
  },
  {
    uid: 'netease:496869422',
    platform: 'netease',
    id: '496869422',
    title: 'Merry Christmas Mr. Lawrence',
    artists: ['Ryuichi Sakamoto'],
    album: 'Coda',
    coverUrl: 'https://p2.music.126.net/7X_dM0a1x0N9Z6a4B2c8eA==/109951163095628490.jpg?param=300y300',
    durationMs: 286000,
    playable: true,
    qualityTag: 'SQ'
  },
  {
    uid: 'netease:4214238',
    platform: 'netease',
    id: '4214238',
    title: 'Creep',
    artists: ['Radiohead'],
    album: 'Pablo Honey',
    coverUrl: 'https://p2.music.126.net/aA4E5g6H7i8J9k0L1m2N3o==/109951165671122334.jpg?param=300y300',
    durationMs: 238000,
    playable: true,
    qualityTag: 'SQ'
  },
  {
    uid: 'netease:73957',
    platform: 'netease',
    id: '73957',
    title: '噢！乖',
    artists: ['窦唯'],
    album: '黑梦',
    coverUrl: 'https://p2.music.126.net/2V1c3X4z5L6k7J8h9G0f1D==/109951163167482910.jpg?param=300y300',
    durationMs: 314000,
    playable: true,
    qualityTag: 'SQ'
  },
  {
    uid: 'netease:65766',
    platform: 'netease',
    id: '65766',
    title: '富士山下',
    artists: ['陈奕迅'],
    album: 'What’s Going On...?',
    coverUrl: 'https://p2.music.126.net/sS5d6F7g8H9j0K1l2Z3x4C==/109951164008239812.jpg?param=300y300',
    durationMs: 259000,
    playable: true,
    qualityTag: 'SQ'
  }
]

export class MusicAggregator {
  private readonly getCookie: CookieProvider
  private readonly store: AggregatorStoreAdapter

  constructor(getCookie: CookieProvider, store: AggregatorStoreAdapter) {
    this.getCookie = getCookie
    this.store = store
  }

  async getAccountStatus(platform: PlatformId): Promise<AccountStatus> {
    const cookie = await this.safeGetCookie(platform)
    if (platform === 'netease') {
      return getNeteaseAccountStatus(cookie)
    }
    return getQQMusicAccountStatus(cookie)
  }

  async search(
    query: string,
    mode: 'merged' | PlatformId = 'merged'
  ): Promise<{
    merged: UnifiedTrack[]
    netease: UnifiedTrack[]
    qqmusic: UnifiedTrack[]
  }> {
    const keyword = query.trim()
    if (!keyword) {
      return { merged: [], netease: [], qqmusic: [] }
    }

    if (mode === 'netease') {
      const neCookie = await this.safeGetCookie('netease')
      const netease = await searchNeteaseTracks(keyword, neCookie, 30)
      return { merged: netease, netease, qqmusic: [] }
    }

    if (mode === 'qqmusic') {
      const qqCookie = await this.safeGetCookie('qqmusic')
      const qqmusic = await searchQQMusicTracks(keyword, qqCookie, 30)
      return { merged: qqmusic, netease: [], qqmusic }
    }

    const [neCookie, qqCookie] = await Promise.all([
      this.safeGetCookie('netease'),
      this.safeGetCookie('qqmusic')
    ])

    const [netease, qqmusic] = await Promise.all([
      searchNeteaseTracks(keyword, neCookie, 30),
      searchQQMusicTracks(keyword, qqCookie, 30)
    ])

    const preferred = this.store.getAccountPriority()
    const merged = mergeDualTrackLists(netease, qqmusic, preferred)

    return { merged, netease, qqmusic }
  }

  async getFeaturedMoodTracks(): Promise<{
    title: string
    subtitle: string
    tracks: UnifiedTrack[]
  }> {
    const title = '午夜暗房 // 03:00 AM'
    const subtitle = '雨夜、黑胶与无人打扰的独处时刻'

    const [neCookie, qqCookie] = await Promise.all([
      this.safeGetCookie('netease'),
      this.safeGetCookie('qqmusic')
    ])
    const preferred = this.store.getAccountPriority()

    const results = await Promise.all(
      FEATURED_MOOD_SEEDS.map(async (seed) => {
        try {
          const [neList, qqList] = await Promise.all([
            searchNeteaseTracks(seed, neCookie, 5),
            searchQQMusicTracks(seed, qqCookie, 5)
          ])
          const merged = mergeDualTrackLists(neList, qqList, preferred)
          return (
            merged.find(
              (t) =>
                t.playable &&
                !t.previewOnly &&
                !VARIANT_KEYWORDS_REGEX.test(t.title)
            ) ??
            merged.find((t) => t.playable && !VARIANT_KEYWORDS_REGEX.test(t.title)) ??
            merged[0] ??
            null
          )
        } catch {
          return null
        }
      })
    )

    const seenKeys = new Set<string>()
    const tracks: UnifiedTrack[] = []

    for (const item of results) {
      if (!item) continue
      const dedupeKey = `${normalizeSongTitle(item.title)}::${extractArtistTokens(item.artists)[0] ?? ''}`
      if (seenKeys.has(dedupeKey)) continue
      seenKeys.add(dedupeKey)
      tracks.push(item)
    }

    if (tracks.length === 0) {
      return {
        title,
        subtitle,
        tracks: STATIC_FALLBACK_MOOD_TRACKS
      }
    }

    return {
      title,
      subtitle,
      tracks
    }
  }

  async resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback> {
    // 1. Check user's manual source override first
    const manualTarget = this.store.getManualOverride(track.uid)
    if (manualTarget) {
      const overrideStream = await this.fetchPlatformStream(
        manualTarget.platform,
        manualTarget.id
      )
      if (overrideStream.url) {
        return {
          url: overrideStream.url,
          actualPlatform: manualTarget.platform,
          actualTrackId: manualTarget.id,
          isFallback: true,
          fallbackReason: 'manual_override',
          qualityLabel: overrideStream.qualityLabel,
          isPreview30s: overrideStream.isPreview30s || undefined,
          matchedTrackTitle: manualTarget.title,
          matchedArtists: manualTarget.artists
        }
      }
    }

    // 2. Request stream from original platform
    const primaryStream = await this.fetchPlatformStream(track.platform, track.id)

    if (primaryStream.url && !primaryStream.isPreview30s) {
      return {
        url: primaryStream.url,
        actualPlatform: track.platform,
        actualTrackId: track.id,
        isFallback: false,
        qualityLabel: primaryStream.qualityLabel,
        isPreview30s: false
      }
    }

    // 3. Original platform is either greyed-out (no URL) or 30s VIP trial:
    // Automatically search the opposite platform and apply the Triple Anti-Mismatch Filter
    const fallbackReason: FallbackReason = primaryStream.isPreview30s
      ? 'vip_preview_30s'
      : 'grey_copyright'

    const otherPlatform: PlatformId = track.platform === 'netease' ? 'qqmusic' : 'netease'
    const strictCandidates = await this.findStrictOppositeCandidates(track, otherPlatform)

    let bestAltPreview: {
      cand: UnifiedTrack
      url: string
      qualityLabel: string
    } | null = null

    for (const cand of strictCandidates.slice(0, 3)) {
      const altStream = await this.fetchPlatformStream(otherPlatform, cand.id)
      if (!altStream.url) continue

      if (!altStream.isPreview30s) {
        return {
          url: altStream.url,
          actualPlatform: otherPlatform,
          actualTrackId: cand.id,
          isFallback: true,
          fallbackReason,
          qualityLabel: altStream.qualityLabel,
          isPreview30s: false,
          matchedTrackTitle: cand.title,
          matchedArtists: cand.artists
        }
      }

      if (!bestAltPreview) {
        bestAltPreview = {
          cand,
          url: altStream.url,
          qualityLabel: altStream.qualityLabel
        }
      }
    }

    // 4. Honest compliant fallback when neither platform provides a full non-VIP stream:
    // If primary has an official 30s preview, keep primary 30s preview
    if (primaryStream.url && primaryStream.isPreview30s) {
      return {
        url: primaryStream.url,
        actualPlatform: track.platform,
        actualTrackId: track.id,
        isFallback: false,
        qualityLabel: primaryStream.qualityLabel,
        isPreview30s: true
      }
    }

    // If primary was completely greyed out without URL, a 30s preview from the opposite platform is better than silence
    if (bestAltPreview) {
      return {
        url: bestAltPreview.url,
        actualPlatform: otherPlatform,
        actualTrackId: bestAltPreview.cand.id,
        isFallback: true,
        fallbackReason: 'grey_copyright',
        qualityLabel: bestAltPreview.qualityLabel,
        isPreview30s: true,
        matchedTrackTitle: bestAltPreview.cand.title,
        matchedArtists: bestAltPreview.cand.artists
      }
    }

    return {
      url: '',
      actualPlatform: track.platform,
      actualTrackId: track.id,
      isFallback: false,
      qualityLabel: '暂无可用音源',
      error: '该曲目在双平台均受版权限制或需登录对应平台 VIP 会员后收听完整版'
    }
  }

  async getAlternativeCandidates(track: UnifiedTrack): Promise<UnifiedTrack[]> {
    const searchQuery = `${track.title} ${track.artists.slice(0, 2).join(' ')}`.trim()
    if (!searchQuery) return []

    const [neCookie, qqCookie] = await Promise.all([
      this.safeGetCookie('netease'),
      this.safeGetCookie('qqmusic')
    ])

    const [neTracks, qqTracks] = await Promise.all([
      searchNeteaseTracks(searchQuery, neCookie, 12),
      searchQQMusicTracks(searchQuery, qqCookie, 12)
    ])

    const otherPlatform: PlatformId = track.platform === 'netease' ? 'qqmusic' : 'netease'
    const combined = [...qqTracks, ...neTracks].filter((cand) => cand.uid !== track.uid)

    return combined.sort((a, b) => {
      const aStrict = passesStrictTripleFilter(track, a) ? 1 : 0
      const bStrict = passesStrictTripleFilter(track, b) ? 1 : 0
      if (aStrict !== bStrict) return bStrict - aStrict

      const aOther = a.platform === otherPlatform ? 1 : 0
      const bOther = b.platform === otherPlatform ? 1 : 0
      if (aOther !== bOther) return bOther - aOther

      const aFull = a.playable && !a.previewOnly ? 2 : a.playable ? 1 : 0
      const bFull = b.playable && !b.previewOnly ? 2 : b.playable ? 1 : 0
      if (aFull !== bFull) return bFull - aFull

      const aDiff =
        track.durationMs > 0 && a.durationMs > 0
          ? Math.abs(a.durationMs - track.durationMs)
          : 5000
      const bDiff =
        track.durationMs > 0 && b.durationMs > 0
          ? Math.abs(b.durationMs - track.durationMs)
          : 5000
      return aDiff - bDiff
    })
  }

  async getLyrics(track: UnifiedTrack): Promise<LyricPayload> {
    const primaryRaw = await this.fetchPlatformRawLyrics(
      track.platform,
      track.id,
      track.extraId
    )

    const primaryPayload = parseLyricsPayload({
      ...primaryRaw,
      platform: track.platform,
      borrowedFromOther: false
    })

    const hasLines = primaryPayload.lines.length > 0
    const hasTranslation = primaryPayload.lines.some((l) => Boolean(l.translation))
    const needsTranslation = hasLines && !hasTranslation && !containsMostlyCjk(primaryPayload.lines)

    if (hasLines && primaryPayload.hasWordTiming && !needsTranslation) {
      return primaryPayload
    }

    // Attempt cross-platform lyrics borrowing for missing lines, word-timing, or translation
    const otherPlatform: PlatformId = track.platform === 'netease' ? 'qqmusic' : 'netease'
    let altTrackId =
      track.matchedAlt?.platform === otherPlatform ? track.matchedAlt.id : ''
    let altExtraId =
      track.matchedAlt?.platform === otherPlatform ? track.matchedAlt.extraId : undefined

    if (!altTrackId) {
      const candidates = await this.findStrictOppositeCandidates(track, otherPlatform)
      if (candidates.length > 0) {
        altTrackId = candidates[0].id
        altExtraId = candidates[0].extraId
      }
    }

    if (!altTrackId) {
      return primaryPayload
    }

    const otherRaw = await this.fetchPlatformRawLyrics(otherPlatform, altTrackId, altExtraId)
    const otherPayload = parseLyricsPayload({
      ...otherRaw,
      platform: otherPlatform,
      borrowedFromOther: true
    })

    // Case 1: Current platform had no lyrics at all, borrow everything from opposite platform
    if (!hasLines && otherPayload.lines.length > 0) {
      return otherPayload
    }

    // Case 2: Current platform lacked word-level timing, while opposite platform has true karaoke word timing
    if (!primaryPayload.hasWordTiming && otherPayload.hasWordTiming && otherPayload.lines.length > 0) {
      return parseLyricsPayload({
        lrc: otherRaw.lrc || primaryRaw.lrc,
        yrc: otherRaw.yrc,
        qrc: otherRaw.qrc,
        tlyric: otherRaw.tlyric || primaryRaw.tlyric,
        platform: otherPlatform,
        borrowedFromOther: true
      })
    }

    // Case 3: Current platform lacked Chinese translation, borrow translation from opposite platform
    if (!hasTranslation && otherRaw.tlyric) {
      const mergedWithBorrowedTrans = parseLyricsPayload({
        ...primaryRaw,
        tlyric: otherRaw.tlyric,
        platform: track.platform,
        borrowedFromOther: true
      })
      if (mergedWithBorrowedTrans.lines.some((l) => Boolean(l.translation))) {
        return mergedWithBorrowedTrans
      }
    }

    return primaryPayload
  }

  async getUserPlaylists(
    platform: PlatformId,
    userId = ''
  ): Promise<UnifiedPlaylist[]> {
    const cookie = await this.safeGetCookie(platform)
    if (platform === 'netease') {
      return getNeteaseUserPlaylists(userId, cookie)
    }
    return getQQMusicUserPlaylists(userId, cookie)
  }

  async getPlaylistTracks(
    platform: PlatformId,
    remoteId: string
  ): Promise<{ playlist?: Partial<UnifiedPlaylist>; tracks: UnifiedTrack[] }> {
    const cookie = await this.safeGetCookie(platform)
    if (platform === 'netease') {
      return getNeteasePlaylistDetail(remoteId, cookie)
    }
    return getQQMusicPlaylistDetail(remoteId, cookie)
  }

  async syncPlaylistTracks(
    platform: PlatformId,
    remotePlaylistId: string,
    op: 'add' | 'del',
    trackId: string,
    extraId?: string
  ): Promise<boolean> {
    const cookie = await this.safeGetCookie(platform)
    if (platform === 'netease') {
      return manipulateNeteasePlaylistTracks(cookie, remotePlaylistId, op, trackId)
    }
    return manipulateQQMusicPlaylistTracks(cookie, remotePlaylistId, op, trackId, extraId)
  }

  async syncLikeTrack(
    platform: PlatformId,
    trackId: string,
    liked: boolean,
    extraId?: string
  ): Promise<boolean> {
    const cookie = await this.safeGetCookie(platform)
    if (platform === 'netease') {
      return likeNeteaseTrack(cookie, trackId, liked)
    }
    return likeQQMusicTrack(cookie, trackId, liked, extraId)
  }

  async renameRemotePlaylist(
    platform: PlatformId,
    remotePlaylistId: string,
    newName: string
  ): Promise<boolean> {
    const cookie = await this.safeGetCookie(platform)
    if (platform === 'netease') {
      return renameNeteasePlaylist(cookie, remotePlaylistId, newName)
    }
    return renameQQMusicPlaylist(cookie, remotePlaylistId, newName)
  }

  private async safeGetCookie(platform: PlatformId): Promise<string> {
    try {
      return (await this.getCookie(platform)) || ''
    } catch {
      return ''
    }
  }

  private async fetchPlatformStream(
    platform: PlatformId,
    trackId: string
  ): Promise<{ url: string; isPreview30s: boolean; qualityLabel: string }> {
    const cookie = await this.safeGetCookie(platform)
    if (platform === 'netease') {
      return getNeteaseStreamUrl(trackId, cookie)
    }
    return getQQMusicStreamUrl(trackId, cookie)
  }

  private async fetchPlatformRawLyrics(
    platform: PlatformId,
    trackId: string,
    extraId?: string
  ): Promise<{ lrc?: string; tlyric?: string; yrc?: string; qrc?: string }> {
    const cookie = await this.safeGetCookie(platform)
    if (platform === 'netease') {
      return getNeteaseRawLyrics(trackId, cookie)
    }
    return getQQMusicRawLyrics(trackId, cookie, extraId)
  }

  private async findStrictOppositeCandidates(
    track: UnifiedTrack,
    otherPlatform: PlatformId
  ): Promise<UnifiedTrack[]> {
    const cookie = await this.safeGetCookie(otherPlatform)
    const primaryArtist = track.artists[0] ?? ''
    const query = `${track.title} ${primaryArtist}`.trim()

    const rawCandidates =
      otherPlatform === 'netease'
        ? await searchNeteaseTracks(query, cookie, 15)
        : await searchQQMusicTracks(query, cookie, 15)

    const strictMatches = rawCandidates.filter((cand) =>
      passesStrictTripleFilter(track, cand)
    )

    // If track already carried a pre-paired matchedAlt from merged search, prioritize or include it
    if (track.matchedAlt && track.matchedAlt.platform === otherPlatform) {
      const altId = track.matchedAlt.id
      const existingIdx = strictMatches.findIndex((c) => c.id === altId)
      if (existingIdx > 0) {
        const [item] = strictMatches.splice(existingIdx, 1)
        strictMatches.unshift(item)
      } else if (existingIdx === -1) {
        strictMatches.unshift({
          uid: `${otherPlatform}:${altId}`,
          platform: otherPlatform,
          id: altId,
          extraId: track.matchedAlt.extraId,
          title: track.title,
          artists: track.artists,
          album: track.album,
          coverUrl: track.coverUrl,
          durationMs: track.durationMs,
          playable: track.matchedAlt.playable,
          previewOnly: track.matchedAlt.previewOnly,
          qualityTag: track.matchedAlt.qualityTag
        })
      }
    }

    return strictMatches.sort((a, b) => {
      const aFull = a.playable && !a.previewOnly ? 2 : a.playable ? 1 : 0
      const bFull = b.playable && !b.previewOnly ? 2 : b.playable ? 1 : 0
      if (aFull !== bFull) return bFull - aFull

      const aDiff =
        track.durationMs > 0 && a.durationMs > 0
          ? Math.abs(a.durationMs - track.durationMs)
          : 0
      const bDiff =
        track.durationMs > 0 && b.durationMs > 0
          ? Math.abs(b.durationMs - track.durationMs)
          : 0
      return aDiff - bDiff
    })
  }
}
