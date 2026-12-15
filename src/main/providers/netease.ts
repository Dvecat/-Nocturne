import type { AccountStatus, UnifiedPlaylist, UnifiedTrack } from '../../shared/types'

const NETEASE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

const REQUEST_TIMEOUT_MS = 8000

function buildNeteaseCookie(rawCookie: string): string {
  const trimmed = (rawCookie || '').trim().replace(/;\s*$/, '')
  const extras: string[] = []
  if (!/(?:^|;\s*)os=/i.test(trimmed)) {
    extras.push('os=pc')
  }
  if (!/(?:^|;\s*)appver=/i.test(trimmed)) {
    extras.push('appver=2.10.13')
  }
  if (!trimmed) {
    return extras.join('; ')
  }
  return extras.length > 0 ? `${trimmed}; ${extras.join('; ')}` : trimmed
}

function extractCsrfToken(cookie: string): string {
  const match = cookie.match(/(?:^|;\s*)__csrf=([^;]+)/)
  return match?.[1]?.trim() ?? ''
}

function appendCsrf(url: string, cookie: string): string {
  const csrf = extractCsrfToken(cookie)
  if (!csrf) return url
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}csrf_token=${encodeURIComponent(csrf)}`
}

function normalizeHttpsUrl(url?: string | null, sizeParam?: string): string {
  if (!url) return ''
  let clean = url.trim().replace(/^http:\/\//i, 'https://')
  if (sizeParam && !clean.includes('param=')) {
    clean += (clean.includes('?') ? '&' : '?') + `param=${sizeParam}`
  }
  return clean
}

async function neteaseFetchJson<T>(
  url: string,
  cookie: string,
  options: {
    method?: 'GET' | 'POST'
    form?: Record<string, string>
  } = {}
): Promise<T | null> {
  const method = options.method ?? (options.form ? 'POST' : 'GET')
  const finalUrl = appendCsrf(url, cookie)
  const headers: Record<string, string> = {
    'User-Agent': NETEASE_UA,
    Referer: 'https://music.163.com/',
    Origin: 'https://music.163.com',
    Accept: 'application/json, text/plain, */*',
    Cookie: buildNeteaseCookie(cookie)
  }

  let body: string | undefined
  if (options.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8'
    body = new URLSearchParams(options.form).toString()
  }

  try {
    const res = await fetch(finalUrl, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!res.ok) return null
    const data = (await res.json()) as T
    return data
  } catch {
    return null
  }
}

interface NeteasePrivilegeRaw {
  id?: number
  st?: number
  fee?: number
  payed?: number
  pl?: number
  fl?: number
  maxbr?: number
  maxBrLevel?: string
  plLevel?: string
  flLevel?: string
  freeTrialPrivilege?: {
    resConsumable?: boolean
    userConsumable?: boolean
  }
}

interface NeteaseSongRaw {
  id: number | string
  name?: string
  ar?: Array<{ id?: number; name?: string }>
  artists?: Array<{ id?: number; name?: string }>
  al?: { id?: number; name?: string; picUrl?: string }
  album?: { id?: number; name?: string; picUrl?: string }
  dt?: number
  duration?: number
  fee?: number
  st?: number
  noCopyrightRcmd?: unknown
  hr?: unknown
  sq?: unknown
  h?: unknown
  privilege?: NeteasePrivilegeRaw
}

function mapNeteaseSong(
  song: NeteaseSongRaw,
  privilegeMap?: Map<string, NeteasePrivilegeRaw>
): UnifiedTrack | null {
  if (!song || song.id == null) return null
  const idStr = String(song.id)
  const title = (song.name ?? '').trim()
  if (!title) return null

  const rawArtists = song.ar ?? song.artists ?? []
  const artists = rawArtists.map((a) => (a?.name ?? '').trim()).filter(Boolean)
  const album = (song.al?.name ?? song.album?.name ?? '').trim()
  const rawCover = song.al?.picUrl ?? song.album?.picUrl ?? ''
  const coverUrl = normalizeHttpsUrl(rawCover, '300y300')
  const durationMs = Math.max(0, Number(song.dt ?? song.duration ?? 0))

  const priv = song.privilege ?? privilegeMap?.get(idStr)
  const fee = Number(song.fee ?? priv?.fee ?? 0)
  const status = Number(priv?.st ?? song.st ?? 0)

  const hasNoCopyright =
    song.noCopyrightRcmd != null || (status < 0 && fee !== 1 && fee !== 4)
  const isUnpurchasedDigitalAlbum = fee === 4 && (!priv || Number(priv.pl ?? 0) <= 0)

  // VIP song (fee === 1): if privilege.pl === 0 or freeTrialPrivilege.resConsumable is true while not payable-unlocked,
  // official Web API serves a 30s trial stream unless user has Black Vinyl VIP.
  const userMaxPlayBr = priv?.pl != null ? Number(priv.pl) : undefined
  const previewOnly =
    !hasNoCopyright &&
    fee === 1 &&
    (userMaxPlayBr === 0 || Boolean(priv?.freeTrialPrivilege?.resConsumable && priv?.payed === 0 && (userMaxPlayBr ?? 0) <= 128000))

  const playable = !hasNoCopyright && !isUnpurchasedDigitalAlbum

  let qualityTag = 'STD'
  if (priv?.maxBrLevel === 'hires' || song.hr) {
    qualityTag = 'Hi-Res'
  } else if ((priv?.maxbr ?? 0) >= 999000 || song.sq) {
    qualityTag = 'SQ'
  } else if ((priv?.maxbr ?? 0) >= 320000 || song.h) {
    qualityTag = 'HQ'
  }
  if (fee === 1 && previewOnly) {
    qualityTag = 'VIP'
  }

  return {
    uid: `netease:${idStr}`,
    platform: 'netease',
    id: idStr,
    title,
    artists: artists.length > 0 ? artists : ['未知艺术家'],
    album,
    coverUrl,
    durationMs,
    playable,
    previewOnly: previewOnly || undefined,
    qualityTag
  }
}

export async function getNeteaseAccountStatus(cookie: string): Promise<AccountStatus> {
  const hasAuthToken = /(?:^|;\s*)MUSIC_U=[^;]+/.test(cookie || '')

  interface AccountResp {
    code?: number
    account?: {
      id?: number
      vipType?: number
      anonimousUser?: boolean
    } | null
    profile?: {
      userId?: number
      nickname?: string
      avatarUrl?: string
      vipType?: number
    } | null
  }

  if (!cookie || !cookie.trim()) {
    return {
      platform: 'netease',
      loggedIn: false
    }
  }

  const data = await neteaseFetchJson<AccountResp>(
    'https://music.163.com/api/nuser/account/get',
    cookie
  )

  const profile = data?.profile
  const isAnonymous = Boolean(data?.account?.anonimousUser)

  if (!profile || !profile.userId || isAnonymous) {
    return {
      platform: 'netease',
      loggedIn: false,
      expiredWarning: hasAuthToken || undefined
    }
  }

  const rawVip = Number(profile.vipType ?? data?.account?.vipType ?? 0)
  let vipType = '普通用户'
  if (rawVip >= 11) {
    vipType = '黑胶VIP'
  } else if (rawVip > 0) {
    vipType = '音乐包会员'
  }

  return {
    platform: 'netease',
    loggedIn: true,
    nickname: profile.nickname || `云村用户 ${profile.userId}`,
    avatarUrl: normalizeHttpsUrl(profile.avatarUrl, '120y120'),
    userId: String(profile.userId),
    vipType
  }
}

export async function searchNeteaseTracks(
  query: string,
  cookie: string,
  limit = 30,
  offset = 0
): Promise<UnifiedTrack[]> {
  const keyword = query.trim()
  if (!keyword) return []

  interface CloudSearchResp {
    code?: number
    result?: {
      songs?: NeteaseSongRaw[]
    }
  }

  const primary = await neteaseFetchJson<CloudSearchResp>(
    'https://music.163.com/api/cloudsearch/pc',
    cookie,
    {
      method: 'POST',
      form: {
        s: keyword,
        type: '1',
        limit: String(limit),
        offset: String(offset),
        total: 'true'
      }
    }
  )

  const cloudSongs = primary?.result?.songs
  if (Array.isArray(cloudSongs) && cloudSongs.length > 0) {
    const mapped: UnifiedTrack[] = []
    for (const s of cloudSongs) {
      const track = mapNeteaseSong(s)
      if (track) mapped.push(track)
    }
    if (mapped.length > 0) return mapped
  }

  // Fallback endpoint: /api/search/get/web
  const fallback = await neteaseFetchJson<CloudSearchResp>(
    'https://music.163.com/api/search/get/web',
    cookie,
    {
      method: 'POST',
      form: {
        s: keyword,
        type: '1',
        limit: String(limit),
        offset: String(offset),
        total: 'true'
      }
    }
  )

  const webSongs = fallback?.result?.songs ?? []
  if (webSongs.length === 0) return []

  // /api/search/get/web sometimes lacks album cover picUrl; batch enrich top tracks via /api/v3/song/detail
  const ids = webSongs
    .slice(0, limit)
    .map((s) => String(s.id))
    .filter(Boolean)
  const enriched = await getNeteaseSongDetails(ids, cookie)
  if (enriched.length > 0) {
    return enriched
  }

  const basicMapped: UnifiedTrack[] = []
  for (const s of webSongs) {
    const track = mapNeteaseSong(s)
    if (track) basicMapped.push(track)
  }
  return basicMapped
}

export async function getNeteaseSongDetails(
  ids: string[],
  cookie: string
): Promise<UnifiedTrack[]> {
  const cleanIds = ids.map((id) => id.trim()).filter((id) => /^\d+$/.test(id))
  if (cleanIds.length === 0) return []

  interface SongDetailResp {
    code?: number
    songs?: NeteaseSongRaw[]
    privileges?: NeteasePrivilegeRaw[]
  }

  const cParam = JSON.stringify(cleanIds.map((id) => ({ id: Number(id) })))
  const idsParam = JSON.stringify(cleanIds.map((id) => Number(id)))

  const resp = await neteaseFetchJson<SongDetailResp>(
    'https://music.163.com/api/v3/song/detail',
    cookie,
    {
      method: 'POST',
      form: {
        c: cParam,
        ids: idsParam
      }
    }
  )

  const songs = resp?.songs ?? []
  const privileges = resp?.privileges ?? []
  const privMap = new Map<string, NeteasePrivilegeRaw>()
  for (const p of privileges) {
    if (p?.id != null) {
      privMap.set(String(p.id), p)
    }
  }

  const byId = new Map<string, UnifiedTrack>()
  for (const s of songs) {
    const mapped = mapNeteaseSong(s, privMap)
    if (mapped) {
      byId.set(mapped.id, mapped)
    }
  }

  const ordered: UnifiedTrack[] = []
  for (const id of cleanIds) {
    const item = byId.get(id)
    if (item) ordered.push(item)
  }
  return ordered
}

export interface NeteaseStreamResult {
  url: string
  isPreview30s: boolean
  qualityLabel: string
  code?: number
}

function formatNeteaseQuality(item: {
  level?: string
  type?: string
  br?: number
  freeTrialInfo?: unknown
}): string {
  const typeUpper = (item.type ?? '').toUpperCase()
  const br = Number(item.br ?? 0)
  let base = '128k 标准'

  if (item.level === 'hires' || br > 1_000_000) {
    base = 'Hi-Res 无损'
  } else if (item.level === 'lossless' || typeUpper === 'FLAC' || br >= 700_000) {
    base = 'FLAC 无损'
  } else if (item.level === 'exhigh' || br >= 300_000) {
    base = '320k HQ'
  } else if (item.level === 'higher' || br >= 190_000) {
    base = '192k 高品'
  }

  if (item.freeTrialInfo != null) {
    return `${base} · 30s试听`
  }
  return base
}

export async function getNeteaseStreamUrl(
  trackId: string,
  cookie: string
): Promise<NeteaseStreamResult> {
  const cleanId = trackId.trim()
  if (!cleanId) {
    return { url: '', isPreview30s: false, qualityLabel: '无音源' }
  }

  interface PlayerUrlResp {
    code?: number
    data?: Array<{
      id?: number
      url?: string | null
      br?: number
      type?: string
      level?: string
      code?: number
      freeTrialInfo?: { start?: number; end?: number } | null
    }>
  }

  const v1Url = `https://music.163.com/api/song/enhance/player/url/v1?ids=${encodeURIComponent(
    `[${cleanId}]`
  )}&level=exhigh&encodeType=flac`

  const v1Resp = await neteaseFetchJson<PlayerUrlResp>(v1Url, cookie, {
    method: 'POST',
    form: {
      ids: `[${cleanId}]`,
      level: 'exhigh',
      encodeType: 'flac'
    }
  })

  const v1Item = v1Resp?.data?.[0]
  if (v1Item?.url) {
    return {
      url: normalizeHttpsUrl(v1Item.url),
      isPreview30s: v1Item.freeTrialInfo != null,
      qualityLabel: formatNeteaseQuality(v1Item),
      code: v1Item.code
    }
  }

  // Fallback to legacy player/url endpoint
  const fallbackUrl = `https://music.163.com/api/song/enhance/player/url?ids=${encodeURIComponent(
    `[${cleanId}]`
  )}&br=320000`

  const legacyResp = await neteaseFetchJson<PlayerUrlResp>(fallbackUrl, cookie)
  const legacyItem = legacyResp?.data?.[0]
  if (legacyItem?.url) {
    return {
      url: normalizeHttpsUrl(legacyItem.url),
      isPreview30s: legacyItem.freeTrialInfo != null,
      qualityLabel: formatNeteaseQuality(legacyItem),
      code: legacyItem.code
    }
  }

  return {
    url: '',
    isPreview30s: false,
    qualityLabel: '无版权/受限',
    code: v1Item?.code ?? legacyItem?.code
  }
}

export interface NeteaseRawLyrics {
  lrc?: string
  tlyric?: string
  yrc?: string
}

export async function getNeteaseRawLyrics(
  trackId: string,
  cookie: string
): Promise<NeteaseRawLyrics> {
  interface LyricResp {
    code?: number
    lrc?: { lyric?: string }
    tlyric?: { lyric?: string }
    yrc?: { lyric?: string }
  }

  const url = `https://music.163.com/api/song/lyric?id=${encodeURIComponent(
    trackId
  )}&lv=-1&kv=-1&tv=-1&yv=-1`

  const resp = await neteaseFetchJson<LyricResp>(url, cookie)
  return {
    lrc: resp?.lrc?.lyric || undefined,
    tlyric: resp?.tlyric?.lyric || undefined,
    yrc: resp?.yrc?.lyric || undefined
  }
}

export async function getNeteaseUserPlaylists(
  userId: string,
  cookie: string
): Promise<UnifiedPlaylist[]> {
  let uid = userId.trim()
  if (!uid) {
    const acc = await getNeteaseAccountStatus(cookie)
    uid = acc.userId ?? ''
  }
  if (!uid) return []

  interface PlaylistListResp {
    code?: number
    playlist?: Array<{
      id?: number
      name?: string
      description?: string | null
      coverImgUrl?: string
      trackCount?: number
      specialType?: number
      userId?: number
      creator?: { userId?: number }
    }>
  }

  const url = `https://music.163.com/api/user/playlist?uid=${encodeURIComponent(
    uid
  )}&limit=100&offset=0`
  const resp = await neteaseFetchJson<PlaylistListResp>(url, cookie)
  const list = resp?.playlist ?? []

  return list
    .filter((pl) => pl && pl.id != null)
    .map((pl) => {
      const remoteId = String(pl.id)
      const ownerId = String(pl.userId ?? pl.creator?.userId ?? '')
      const isFav = pl.specialType === 5
      return {
        id: `netease:${remoteId}`,
        kind: 'netease' as const,
        platform: 'netease' as const,
        remoteId,
        name: isFav ? '我喜欢的音乐 (网易云)' : pl.name || '未命名歌单',
        description: pl.description ?? undefined,
        coverUrl: normalizeHttpsUrl(pl.coverImgUrl, '300y300') || undefined,
        trackCount: Number(pl.trackCount ?? 0),
        isFavoriteList: isFav || undefined,
        editable: ownerId === uid
      }
    })
}

export async function getNeteasePlaylistDetail(
  playlistId: string,
  cookie: string
): Promise<{ playlist?: Partial<UnifiedPlaylist>; tracks: UnifiedTrack[] }> {
  const cleanId = playlistId.trim()
  if (!cleanId) return { tracks: [] }

  interface PlaylistDetailResp {
    code?: number
    playlist?: {
      id?: number
      name?: string
      description?: string | null
      coverImgUrl?: string
      trackCount?: number
      specialType?: number
      tracks?: NeteaseSongRaw[]
      trackIds?: Array<{ id?: number }>
    }
    privileges?: NeteasePrivilegeRaw[]
  }

  const url = `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(
    cleanId
  )}&n=1000`
  const resp = await neteaseFetchJson<PlaylistDetailResp>(url, cookie, {
    method: 'POST',
    form: {
      id: cleanId,
      n: '1000',
      s: '0'
    }
  })

  const pl = resp?.playlist
  if (!pl) return { tracks: [] }

  const privMap = new Map<string, NeteasePrivilegeRaw>()
  for (const p of resp?.privileges ?? []) {
    if (p?.id != null) {
      privMap.set(String(p.id), p)
    }
  }

  const inlineTracks = pl.tracks ?? []
  const allTrackIds = (pl.trackIds ?? [])
    .map((t) => (t?.id != null ? String(t.id) : ''))
    .filter(Boolean)

  let tracks: UnifiedTrack[] = []

  if (allTrackIds.length > inlineTracks.length) {
    const targetIds = allTrackIds.slice(0, 200)
    const inlineMap = new Map<string, UnifiedTrack>()
    for (const raw of inlineTracks) {
      const mapped = mapNeteaseSong(raw, privMap)
      if (mapped) inlineMap.set(mapped.id, mapped)
    }

    const missingIds = targetIds.filter((id) => !inlineMap.has(id))
    if (missingIds.length > 0) {
      const fetched = await getNeteaseSongDetails(missingIds, cookie)
      for (const t of fetched) {
        inlineMap.set(t.id, t)
      }
    }

    tracks = targetIds
      .map((id) => inlineMap.get(id))
      .filter((t): t is UnifiedTrack => Boolean(t))
  } else {
    for (const raw of inlineTracks) {
      const mapped = mapNeteaseSong(raw, privMap)
      if (mapped) tracks.push(mapped)
    }
  }

  const playlistMeta: Partial<UnifiedPlaylist> = {
    id: `netease:${cleanId}`,
    kind: 'netease',
    platform: 'netease',
    remoteId: cleanId,
    name: pl.name || '网易云歌单',
    description: pl.description ?? undefined,
    coverUrl: normalizeHttpsUrl(pl.coverImgUrl, '300y300') || undefined,
    trackCount: Number(pl.trackCount ?? tracks.length),
    isFavoriteList: pl.specialType === 5 || undefined
  }

  return { playlist: playlistMeta, tracks }
}

export async function manipulateNeteasePlaylistTracks(
  cookie: string,
  remotePlaylistId: string,
  op: 'add' | 'del',
  trackId: string
): Promise<boolean> {
  if (!cookie.trim() || !remotePlaylistId.trim() || !trackId.trim()) return false

  interface ManipulateResp {
    code?: number
  }

  const resp = await neteaseFetchJson<ManipulateResp>(
    'https://music.163.com/api/playlist/manipulate/tracks',
    cookie,
    {
      method: 'POST',
      form: {
        op,
        pid: remotePlaylistId.trim(),
        trackIds: JSON.stringify([trackId.trim()]),
        imme: 'true'
      }
    }
  )

  // code 200 = updated, code 502 = duplicate track already in playlist
  return resp?.code === 200 || (op === 'add' && resp?.code === 502)
}

export async function likeNeteaseTrack(
  cookie: string,
  trackId: string,
  liked: boolean
): Promise<boolean> {
  if (!cookie.trim() || !trackId.trim()) return false

  interface LikeResp {
    code?: number
  }

  const url = `https://music.163.com/api/radio/like?alg=itembased&trackId=${encodeURIComponent(
    trackId.trim()
  )}&like=${liked ? 'true' : 'false'}&time=25`

  const resp = await neteaseFetchJson<LikeResp>(url, cookie, {
    method: 'POST',
    form: {
      trackId: trackId.trim(),
      like: liked ? 'true' : 'false'
    }
  })

  return resp?.code === 200
}

export async function renameNeteasePlaylist(
  cookie: string,
  remotePlaylistId: string,
  newName: string
): Promise<boolean> {
  if (!cookie.trim() || !remotePlaylistId.trim() || !newName.trim()) return false

  interface RenameResp {
    code?: number
  }

  const resp = await neteaseFetchJson<RenameResp>(
    'https://music.163.com/api/playlist/update/name',
    cookie,
    {
      method: 'POST',
      form: {
        id: remotePlaylistId.trim(),
        name: newName.trim()
      }
    }
  )

  return resp?.code === 200
}
