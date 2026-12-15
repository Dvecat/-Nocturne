import type { AccountStatus, UnifiedPlaylist, UnifiedTrack } from '../../shared/types'

const QQ_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

const REQUEST_TIMEOUT_MS = 8000

// Cache mapping from QQ Music disstid -> dirid for playlist add/remove/rename mutations
const dissidToDiridCache = new Map<string, number>()

function getCookieValue(cookie: string, key: string): string {
  if (!cookie) return ''
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const regex = new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`)
  const match = cookie.match(regex)
  return match?.[1]?.trim() ?? ''
}

export function extractQQUin(cookie: string): string {
  const raw =
    getCookieValue(cookie, 'uin') ||
    getCookieValue(cookie, 'wxuin') ||
    getCookieValue(cookie, 'p_uin') ||
    getCookieValue(cookie, 'o_cookie') ||
    ''
  const cleaned = raw.replace(/^[oO]+/, '').replace(/^0+/, '')
  return /^\d+$/.test(cleaned) ? cleaned : '0'
}

export function extractQQAuthKey(cookie: string): string {
  return (
    getCookieValue(cookie, 'qm_keyst') ||
    getCookieValue(cookie, 'qqmusic_key') ||
    getCookieValue(cookie, 'p_skey') ||
    getCookieValue(cookie, 'skey') ||
    ''
  )
}

export function getGTK(cookie: string): number {
  const token = extractQQAuthKey(cookie)
  let hash = 5381
  for (let i = 0; i < token.length; i++) {
    hash += (hash << 5) + token.charCodeAt(i)
  }
  return hash & 0x7fffffff
}

function unwrapJsonp(rawText: string): string {
  const trimmed = rawText.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return trimmed
  }
  const match = trimmed.match(/^[a-zA-Z0-9_$.]+\(([\s\S]*)\)\s*;?$/)
  return match?.[1] ?? trimmed
}

async function qqFetchJson<T>(
  url: string,
  cookie: string,
  options: {
    method?: 'GET' | 'POST'
    jsonBody?: unknown
    formBody?: Record<string, string>
  } = {}
): Promise<T | null> {
  const method =
    options.method ?? (options.jsonBody || options.formBody ? 'POST' : 'GET')

  const headers: Record<string, string> = {
    'User-Agent': QQ_UA,
    Referer: 'https://y.qq.com/',
    Origin: 'https://y.qq.com',
    Accept: 'application/json, text/plain, */*'
  }
  if (cookie && cookie.trim()) {
    headers.Cookie = cookie.trim()
  }

  let body: string | undefined
  if (options.jsonBody !== undefined) {
    headers['Content-Type'] = 'application/json; charset=UTF-8'
    body = JSON.stringify(options.jsonBody)
  } else if (options.formBody) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8'
    body = new URLSearchParams(options.formBody).toString()
  }

  try {
    const res = await fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!res.ok) return null
    const text = await res.text()
    if (!text) return null
    return JSON.parse(unwrapJsonp(text)) as T
  } catch {
    return null
  }
}

function buildMusicuComm(cookie: string): Record<string, unknown> {
  const uin = extractQQUin(cookie)
  const authKey = extractQQAuthKey(cookie)
  const isWechat =
    getCookieValue(cookie, 'login_type') === '2' ||
    authKey.startsWith('W_X') ||
    (!getCookieValue(cookie, 'uin') && Boolean(getCookieValue(cookie, 'wxuin')))

  const comm: Record<string, unknown> = {
    ct: 24,
    cv: 0,
    format: 'json',
    inCharset: 'utf-8',
    outCharset: 'utf-8',
    uin: Number.isSafeInteger(Number(uin)) ? Number(uin) : uin
  }
  if (authKey) {
    comm.authst = authKey
    comm.qqmusic_key = authKey
    comm.qm_keyst = authKey
  }
  if (isWechat) {
    comm.tmeLoginType = '1'
  } else if (authKey) {
    comm.tmeLoginType = '2'
  }
  return comm
}

interface QQSongRaw {
  id?: number
  songid?: number
  mid?: string
  songmid?: string
  name?: string
  title?: string
  songname?: string
  singer?: Array<{ id?: number; mid?: string; name?: string; title?: string }>
  album?: { id?: number; mid?: string; pmid?: string; name?: string; title?: string }
  albummid?: string
  albumname?: string
  interval?: number
  pay?: {
    pay_play?: number
    payplay?: number
    pay_album?: number
    payalbum?: number
  }
  file?: {
    media_mid?: string
    size_hires?: number
    size_flac?: number
    size_320mp3?: number
    size_128mp3?: number
    size_96aac?: number
  }
  sizeflac?: number
  size320?: number
  size128?: number
  action?: {
    switch?: number
    msgpay?: number
  }
  switch?: number
}

function mapQQSong(song: QQSongRaw, hasLoginKey = false): UnifiedTrack | null {
  if (!song) return null
  const mid = (song.mid ?? song.songmid ?? '').trim()
  const numericId = song.id ?? song.songid
  if (!mid) return null

  const title = (song.title ?? song.name ?? song.songname ?? '').trim()
  if (!title) return null

  const artists = (song.singer ?? [])
    .map((s) => (s?.title ?? s?.name ?? '').trim())
    .filter(Boolean)

  const album = (
    song.album?.title ??
    song.album?.name ??
    song.albumname ??
    ''
  ).trim()

  const albumMid = (
    song.album?.mid ??
    song.album?.pmid ??
    song.albummid ??
    ''
  ).trim()

  const coverUrl = albumMid
    ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg`
    : ''

  const durationMs = Math.max(0, Number(song.interval ?? 0) * 1000)

  const payPlay = Number(song.pay?.pay_play ?? song.pay?.payplay ?? 0)
  const payAlbum = Number(song.pay?.pay_album ?? song.pay?.payalbum ?? 0)
  const rawSwitch = song.action?.switch ?? song.switch

  // switch 65537 or 81921 in QQ Music indicates greyed-out unplayable track
  const isGreyBySwitch =
    typeof rawSwitch === 'number' && (rawSwitch === 65537 || rawSwitch === 81921)
  const playable = !isGreyBySwitch && !(payAlbum === 1 && payPlay === 1 && !hasLoginKey && song.action?.msgpay === 3)
  const previewOnly = playable && payPlay === 1 && !hasLoginKey

  let qualityTag = 'STD'
  if ((song.file?.size_hires ?? 0) > 0) {
    qualityTag = 'Hi-Res'
  } else if ((song.file?.size_flac ?? song.sizeflac ?? 0) > 0) {
    qualityTag = 'SQ'
  } else if ((song.file?.size_320mp3 ?? song.size320 ?? 0) > 0) {
    qualityTag = 'HQ'
  }
  if (payPlay === 1 && !hasLoginKey) {
    qualityTag = 'VIP'
  }

  return {
    uid: `qqmusic:${mid}`,
    platform: 'qqmusic',
    id: mid,
    extraId: numericId != null ? String(numericId) : undefined,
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

export async function getQQMusicAccountStatus(cookie: string): Promise<AccountStatus> {
  if (!cookie || !cookie.trim()) {
    return {
      platform: 'qqmusic',
      loggedIn: false
    }
  }

  const uin = extractQQUin(cookie)
  const authKey = extractQQAuthKey(cookie)

  if (uin === '0' || !authKey) {
    const hadResidualCookie = Boolean(uin !== '0' || authKey)
    return {
      platform: 'qqmusic',
      loggedIn: false,
      expiredWarning: hadResidualCookie || undefined
    }
  }

  const gtk = getGTK(cookie)

  interface MusicuUserResp {
    code?: number
    req_0?: {
      code?: number
      data?: {
        userinfo?: {
          nick?: string
          nickname?: string
          headpic?: string
          iconurl?: string
          vip?: number
          green_vip?: number
        }
        nick?: string
        headpic?: string
      }
    }
    req_1?: {
      code?: number
      data?: {
        vip?: number
        is_vip?: number
        vip_type?: number
        green_vip?: number
      }
    }
  }

  const musicuUrl = `https://u.y.qq.com/cgi-bin/musicu.fcg?g_tk=${gtk}`
  const musicuResp = await qqFetchJson<MusicuUserResp>(musicuUrl, cookie, {
    method: 'POST',
    jsonBody: {
      comm: buildMusicuComm(cookie),
      req_0: {
        module: 'music.UserInfo.userInfoServer',
        method: 'GetLoginUserInfo',
        param: {}
      },
      req_1: {
        module: 'music.vipcenter.VipCenterServer',
        method: 'GetVipInfo',
        param: {}
      }
    }
  })

  // Top-level code 1000 / 200000 means qm_keyst expired
  if (musicuResp?.code === 1000 || musicuResp?.code === 200000) {
    return {
      platform: 'qqmusic',
      loggedIn: false,
      expiredWarning: true
    }
  }

  let nickname =
    musicuResp?.req_0?.data?.userinfo?.nick ||
    musicuResp?.req_0?.data?.userinfo?.nickname ||
    musicuResp?.req_0?.data?.nick ||
    ''

  let avatarUrl =
    musicuResp?.req_0?.data?.userinfo?.headpic ||
    musicuResp?.req_0?.data?.userinfo?.iconurl ||
    musicuResp?.req_0?.data?.headpic ||
    ''

  let isVip = Boolean(
    musicuResp?.req_0?.data?.userinfo?.vip ||
      musicuResp?.req_0?.data?.userinfo?.green_vip ||
      musicuResp?.req_1?.data?.is_vip ||
      musicuResp?.req_1?.data?.vip ||
      musicuResp?.req_1?.data?.green_vip
  )

  // Query profile homepage endpoint for reliable nickname/avatar/vip and favorite playlist metadata
  if (!nickname || !avatarUrl) {
    interface ProfileHomepageResp {
      code?: number
      subcode?: number
      data?: {
        creator?: {
          nick?: string
          headpic?: string
          lvinfo?: Array<{ iconurl?: string }>
          cfinfo?: { vip?: number }
        }
        mymusic?: Array<{ id?: string | number }>
      }
    }

    const profileUrl = `https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838&userid=${encodeURIComponent(
      uin
    )}&reqfrom=1&format=json&inCharset=utf8&outCharset=utf-8&g_tk=${gtk}`

    const profileResp = await qqFetchJson<ProfileHomepageResp>(profileUrl, cookie)
    if (profileResp?.code === 1000) {
      return {
        platform: 'qqmusic',
        loggedIn: false,
        expiredWarning: true
      }
    }
    const creator = profileResp?.data?.creator
    if (creator?.nick && !nickname) {
      nickname = creator.nick
    }
    if (creator?.headpic && !avatarUrl) {
      avatarUrl = creator.headpic
    }
    if (creator?.cfinfo?.vip || (creator?.lvinfo && creator.lvinfo.length > 0)) {
      isVip = isVip || Boolean(creator?.cfinfo?.vip)
    }
    const favDissId = profileResp?.data?.mymusic?.[0]?.id
    if (favDissId) {
      dissidToDiridCache.set(String(favDissId), 201)
    }
  }

  const cleanAvatar = avatarUrl
    ? avatarUrl.replace(/^http:\/\//i, 'https://')
    : /^\d{5,12}$/.test(uin)
      ? `https://q1.qlogo.cn/g?b=qq&nk=${uin}&s=100`
      : undefined

  return {
    platform: 'qqmusic',
    loggedIn: true,
    nickname: nickname.trim() || `QQ音乐用户 (${uin})`,
    avatarUrl: cleanAvatar,
    userId: uin,
    vipType: isVip ? '豪华绿钻' : '普通用户'
  }
}

export async function searchQQMusicTracks(
  query: string,
  cookie: string,
  limit = 30
): Promise<UnifiedTrack[]> {
  const keyword = query.trim()
  if (!keyword) return []

  const hasLoginKey = Boolean(extractQQAuthKey(cookie) && extractQQUin(cookie) !== '0')
  const gtk = getGTK(cookie)

  interface MusicuSearchResp {
    code?: number
    req_0?: {
      code?: number
      data?: {
        body?: {
          song?: {
            list?: QQSongRaw[]
          }
        }
      }
    }
  }

  const musicuUrl = `https://u.y.qq.com/cgi-bin/musicu.fcg?g_tk=${gtk}`
  const primary = await qqFetchJson<MusicuSearchResp>(musicuUrl, cookie, {
    method: 'POST',
    jsonBody: {
      comm: buildMusicuComm(cookie),
      req_0: {
        module: 'music.search.SearchCgiService',
        method: 'DoSearchForQQMusicDesktop',
        param: {
          num_per_page: limit,
          page_num: 1,
          query: keyword,
          search_type: 0
        }
      }
    }
  })

  const desktopList = primary?.req_0?.data?.body?.song?.list
  if (Array.isArray(desktopList) && desktopList.length > 0) {
    const mapped: UnifiedTrack[] = []
    for (const item of desktopList) {
      const track = mapQQSong(item, hasLoginKey)
      if (track) mapped.push(track)
    }
    if (mapped.length > 0) return mapped
  }

  // Fallback endpoint: c.y.qq.com/soso/fcgi-bin/client_search_cp
  interface LegacySearchResp {
    code?: number
    data?: {
      song?: {
        list?: QQSongRaw[]
      }
    }
  }

  const fallbackUrl = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?ct=24&qqmusic_ver=1298&new_json=1&remoteplace=txt.yqq.song&t=0&aggr=1&cr=1&catZhida=1&lossless=0&flag_qc=0&p=1&n=${limit}&w=${encodeURIComponent(
    keyword
  )}&format=json&inCharset=utf8&outCharset=utf-8&g_tk=${gtk}`

  const fallback = await qqFetchJson<LegacySearchResp>(fallbackUrl, cookie)
  const fallbackList = fallback?.data?.song?.list ?? []
  const mapped: UnifiedTrack[] = []
  for (const item of fallbackList) {
    const track = mapQQSong(item, hasLoginKey)
    if (track) mapped.push(track)
  }
  return mapped
}

export interface QQStreamResult {
  url: string
  isPreview30s: boolean
  qualityLabel: string
}

function buildGuid(): string {
  return String(Math.floor(1_000_000_000 + Math.random() * 8_999_999_999))
}

function selectSipHost(sips?: string[]): string {
  if (!Array.isArray(sips) || sips.length === 0) {
    return 'https://ws.stream.qqmusic.qq.com/'
  }
  const httpsHost = sips.find((s) => s && s.startsWith('https://'))
  if (httpsHost) {
    return httpsHost.endsWith('/') ? httpsHost : `${httpsHost}/`
  }
  const first = sips[0].trim().replace(/^http:\/\//i, 'https://')
  return first.endsWith('/') ? first : `${first}/`
}

function detectQQStreamQuality(purl: string): { label: string; isPreview: boolean } {
  const upper = purl.toUpperCase()
  const isPreview = upper.startsWith('RS02') || upper.startsWith('O6M0') || upper.includes('TRY')

  let base = 'AAC 96k'
  if (upper.startsWith('AI00') || upper.startsWith('RS01')) {
    base = 'Hi-Res 无损'
  } else if (upper.startsWith('F000')) {
    base = 'FLAC 无损'
  } else if (upper.startsWith('M800') || upper.startsWith('O600')) {
    base = '320k HQ'
  } else if (upper.startsWith('M500') || upper.startsWith('C400')) {
    base = '128k 标准'
  }

  return {
    label: isPreview ? `${base} · 试听片段` : base,
    isPreview
  }
}

export async function getQQMusicStreamUrl(
  songMid: string,
  cookie: string
): Promise<QQStreamResult> {
  const mid = songMid.trim()
  if (!mid) {
    return { url: '', isPreview30s: false, qualityLabel: '无音源' }
  }

  const uin = extractQQUin(cookie)
  const hasAuth = Boolean(extractQQAuthKey(cookie) && uin !== '0')
  const gtk = getGTK(cookie)
  const guid = buildGuid()

  interface VkeyModuleData {
    sip?: string[]
    midurlinfo?: Array<{
      songmid?: string
      purl?: string
      vkey?: string
      opi30surl?: string
    }>
  }

  interface VkeyResp {
    code?: number
    req_hq?: { code?: number; data?: VkeyModuleData }
    req_std?: { code?: number; data?: VkeyModuleData }
  }

  const payload: Record<string, unknown> = {
    comm: buildMusicuComm(cookie),
    req_std: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: {
        guid,
        songmid: [mid],
        songtype: [0],
        uin,
        loginflag: hasAuth ? 1 : 0,
        platform: '20'
      }
    }
  }

  // Request 320k MP3 alongside standard stream when logged in so Green Diamond VIP gets HQ in 1 round-trip
  if (hasAuth) {
    payload.req_hq = {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: {
        guid,
        filename: [`M800${mid}.mp3`],
        songmid: [mid],
        songtype: [0],
        uin,
        loginflag: 1,
        platform: '20'
      }
    }
  }

  const url = `https://u.y.qq.com/cgi-bin/musicu.fcg?g_tk=${gtk}`
  const resp = await qqFetchJson<VkeyResp>(url, cookie, {
    method: 'POST',
    jsonBody: payload
  })

  const hqInfo = resp?.req_hq?.data?.midurlinfo?.[0]
  const stdInfo = resp?.req_std?.data?.midurlinfo?.[0]

  const chosenData = hqInfo?.purl ? resp?.req_hq?.data : resp?.req_std?.data
  const chosenInfo = hqInfo?.purl ? hqInfo : stdInfo
  const purl = (chosenInfo?.purl ?? '').trim()

  if (purl) {
    const host = selectSipHost(chosenData?.sip)
    const cleanPurl = purl.startsWith('/') ? purl.slice(1) : purl
    const { label, isPreview } = detectQQStreamQuality(cleanPurl)
    return {
      url: `${host}${cleanPurl}`,
      isPreview30s: isPreview,
      qualityLabel: label
    }
  }

  // If full purl is empty, check if official 30s preview URL opi30surl is provided
  const trialUrl = (stdInfo?.opi30surl ?? hqInfo?.opi30surl ?? '').trim()
  if (trialUrl) {
    return {
      url: trialUrl.replace(/^http:\/\//i, 'https://'),
      isPreview30s: true,
      qualityLabel: 'VIP 30s试听'
    }
  }

  return {
    url: '',
    isPreview30s: false,
    qualityLabel: '无版权/绿钻受限'
  }
}

export interface QQRawLyrics {
  lrc?: string
  tlyric?: string
  qrc?: string
}

function decodeBase64IfNeeded(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.includes('[00:') || trimmed.includes('[ti:') || trimmed.startsWith('[')) {
    return trimmed
  }
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf-8').trim()
    return decoded || undefined
  } catch {
    return undefined
  }
}

export async function getQQMusicRawLyrics(
  songMid: string,
  cookie: string,
  extraId?: string
): Promise<QQRawLyrics> {
  const mid = songMid.trim()
  if (!mid) return {}

  const gtk = getGTK(cookie)

  interface LyricNewResp {
    code?: number
    retcode?: number
    lyric?: string
    trans?: string
  }

  const lrcUrl = `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(
    mid
  )}&g_tk=${gtk}&format=json&nobase64=0&inCharset=utf8&outCharset=utf-8`

  const [lrcResp, playLyricResp] = await Promise.all([
    qqFetchJson<LyricNewResp>(lrcUrl, cookie),
    qqFetchJson<{
      req_0?: {
        code?: number
        data?: {
          lyric?: string
          trans?: string
        }
      }
    }>(`https://u.y.qq.com/cgi-bin/musicu.fcg?g_tk=${gtk}`, cookie, {
      method: 'POST',
      jsonBody: {
        comm: buildMusicuComm(cookie),
        req_0: {
          module: 'music.musichallSong.PlayLyricInfo',
          method: 'GetPlayLyricInfo',
          param: {
            songMID: mid,
            songID: extraId && /^\d+$/.test(extraId) ? Number(extraId) : 0,
            crypt: 0
          }
        }
      }
    })
  ])

  const lrc = decodeBase64IfNeeded(lrcResp?.lyric)
  const tlyric = decodeBase64IfNeeded(lrcResp?.trans)

  // Check if PlayLyricInfo returned plaintext QRC (not encrypted hex)
  let qrc: string | undefined
  const rawPlayLyric = playLyricResp?.req_0?.data?.lyric?.trim()
  if (rawPlayLyric) {
    if (rawPlayLyric.includes('LyricContent=') || /\[\d+,\d+\]/.test(rawPlayLyric)) {
      qrc = rawPlayLyric
    } else if (!/^[0-9a-fA-F]+$/.test(rawPlayLyric)) {
      const maybeDecoded = decodeBase64IfNeeded(rawPlayLyric)
      if (
        maybeDecoded &&
        (maybeDecoded.includes('LyricContent=') || /\[\d+,\d+\]/.test(maybeDecoded))
      ) {
        qrc = maybeDecoded
      }
    }
  }

  return { lrc, tlyric, qrc }
}

export async function getQQMusicUserPlaylists(
  userId: string,
  cookie: string
): Promise<UnifiedPlaylist[]> {
  const uin = (userId || extractQQUin(cookie)).trim()
  if (!uin || uin === '0') return []

  const gtk = getGTK(cookie)

  interface ProfileHomepageResp {
    code?: number
    data?: {
      mymusic?: Array<{
        id?: string | number
        title?: string
        picurl?: string
        subtitle?: string
        num0?: number
      }>
      mydiss?: {
        list?: Array<{
          dissid?: string | number
          dirid?: number
          title?: string
          picurl?: string
          subtitle?: string
          num?: number
        }>
      }
    }
  }

  const url = `https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838&userid=${encodeURIComponent(
    uin
  )}&reqfrom=1&format=json&inCharset=utf8&outCharset=utf-8&g_tk=${gtk}`

  const resp = await qqFetchJson<ProfileHomepageResp>(url, cookie)
  const playlists: UnifiedPlaylist[] = []

  // 1. "我喜欢" favorite list
  const favItem = resp?.data?.mymusic?.[0]
  if (favItem && favItem.id != null && String(favItem.id) !== '0') {
    const remoteId = String(favItem.id)
    dissidToDiridCache.set(remoteId, 201)
    const countMatch = (favItem.subtitle ?? '').match(/(\d+)\s*首/)
    const trackCount =
      favItem.num0 != null
        ? Number(favItem.num0)
        : countMatch
          ? Number.parseInt(countMatch[1], 10)
          : 0

    playlists.push({
      id: `qqmusic:${remoteId}`,
      kind: 'qqmusic',
      platform: 'qqmusic',
      remoteId,
      name: '我喜欢 (QQ音乐)',
      coverUrl: favItem.picurl ? favItem.picurl.replace(/^http:\/\//i, 'https://') : undefined,
      trackCount,
      isFavoriteList: true,
      editable: true
    })
  }

  // 2. User-created playlists
  const createdList = resp?.data?.mydiss?.list ?? []
  for (const item of createdList) {
    if (!item || item.dissid == null) continue
    const remoteId = String(item.dissid)
    if (typeof item.dirid === 'number' && item.dirid > 0) {
      dissidToDiridCache.set(remoteId, item.dirid)
    }
    const countMatch = (item.subtitle ?? '').match(/(\d+)\s*首/)
    const trackCount =
      item.num != null
        ? Number(item.num)
        : countMatch
          ? Number.parseInt(countMatch[1], 10)
          : 0

    playlists.push({
      id: `qqmusic:${remoteId}`,
      kind: 'qqmusic',
      platform: 'qqmusic',
      remoteId,
      name: item.title || 'QQ音乐歌单',
      coverUrl: item.picurl ? item.picurl.replace(/^http:\/\//i, 'https://') : undefined,
      trackCount,
      editable: true
    })
  }

  return playlists
}

export async function getQQMusicPlaylistDetail(
  disstid: string,
  cookie: string
): Promise<{ playlist?: Partial<UnifiedPlaylist>; tracks: UnifiedTrack[] }> {
  const cleanId = disstid.trim()
  if (!cleanId) return { tracks: [] }

  const gtk = getGTK(cookie)
  const hasLoginKey = Boolean(extractQQAuthKey(cookie) && extractQQUin(cookie) !== '0')

  interface CdInfoResp {
    code?: number
    cdlist?: Array<{
      disstid?: string | number
      dirid?: number
      dissname?: string
      desc?: string
      logo?: string
      songnum?: number
      songlist?: QQSongRaw[]
    }>
  }

  const url = `https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&new_format=1&disstid=${encodeURIComponent(
    cleanId
  )}&format=json&inCharset=utf8&outCharset=utf-8&g_tk=${gtk}`

  const resp = await qqFetchJson<CdInfoResp>(url, cookie)
  const cd = resp?.cdlist?.[0]
  if (!cd) return { tracks: [] }

  if (typeof cd.dirid === 'number' && cd.dirid > 0) {
    dissidToDiridCache.set(cleanId, cd.dirid)
  }

  const tracks: UnifiedTrack[] = []
  for (const raw of cd.songlist ?? []) {
    const mapped = mapQQSong(raw, hasLoginKey)
    if (mapped) tracks.push(mapped)
  }

  const playlistMeta: Partial<UnifiedPlaylist> = {
    id: `qqmusic:${cleanId}`,
    kind: 'qqmusic',
    platform: 'qqmusic',
    remoteId: cleanId,
    name: cd.dissname || 'QQ音乐歌单',
    description: cd.desc || undefined,
    coverUrl: cd.logo ? cd.logo.replace(/^http:\/\//i, 'https://') : undefined,
    trackCount: Number(cd.songnum ?? tracks.length),
    isFavoriteList: cd.dirid === 201 || undefined
  }

  return { playlist: playlistMeta, tracks }
}

async function resolveDirId(remotePlaylistId: string, cookie: string): Promise<number | null> {
  const clean = remotePlaylistId.trim()
  if (!clean) return null
  if (clean === '201') return 201

  const cached = dissidToDiridCache.get(clean)
  if (cached != null) return cached

  await getQQMusicPlaylistDetail(clean, cookie)
  const afterDetail = dissidToDiridCache.get(clean)
  if (afterDetail != null) return afterDetail

  const uin = extractQQUin(cookie)
  if (uin !== '0') {
    await getQQMusicUserPlaylists(uin, cookie)
    const afterList = dissidToDiridCache.get(clean)
    if (afterList != null) return afterList
  }

  return null
}

async function resolveNumericSongId(
  songMid: string,
  cookie: string,
  extraId?: string
): Promise<string | null> {
  if (extraId && /^\d+$/.test(extraId.trim())) {
    return extraId.trim()
  }
  if (/^\d+$/.test(songMid.trim())) {
    return songMid.trim()
  }

  const gtk = getGTK(cookie)
  interface SongInfoResp {
    req_0?: {
      data?: {
        track_info?: {
          id?: number
        }
      }
    }
  }

  const resp = await qqFetchJson<SongInfoResp>(
    `https://u.y.qq.com/cgi-bin/musicu.fcg?g_tk=${gtk}`,
    cookie,
    {
      method: 'POST',
      jsonBody: {
        comm: buildMusicuComm(cookie),
        req_0: {
          module: 'music.pf_song_detail_svr',
          method: 'get_song_detail_yqq',
          param: {
            song_mid: songMid.trim(),
            song_type: 0
          }
        }
      }
    }
  )

  const id = resp?.req_0?.data?.track_info?.id
  return id != null ? String(id) : null
}

async function addTrackToQQDir(
  cookie: string,
  dirId: number,
  songMid: string
): Promise<boolean> {
  const uin = extractQQUin(cookie)
  if (uin === '0' || !extractQQAuthKey(cookie)) return false
  const gtk = getGTK(cookie)

  interface AddResp {
    code?: number
    subcode?: number
  }

  const url = `https://c.y.qq.com/splcloud/fcgi-bin/fcg_music_add2songdir.fcg?g_tk=${gtk}`
  const resp = await qqFetchJson<AddResp>(url, cookie, {
    method: 'POST',
    formBody: {
      loginUin: uin,
      hostUin: '0',
      format: 'json',
      inCharset: 'utf8',
      outCharset: 'utf-8',
      notice: '0',
      platform: 'yqq.post',
      needNewCode: '0',
      uin,
      midlist: songMid.trim(),
      typelist: '13',
      dirid: String(dirId),
      addtype: '',
      formsender: '4',
      source: '153',
      r2: '0',
      r3: '1',
      utf8: '1',
      g_tk: String(gtk)
    }
  })

  return resp?.code === 0
}

async function removeTrackFromQQDir(
  cookie: string,
  dirId: number,
  songMid: string,
  extraId?: string
): Promise<boolean> {
  const uin = extractQQUin(cookie)
  if (uin === '0' || !extractQQAuthKey(cookie)) return false

  const numericId = await resolveNumericSongId(songMid, cookie, extraId)
  if (!numericId) return false

  const gtk = getGTK(cookie)

  interface DelResp {
    code?: number
    subcode?: number
  }

  const url = `https://c.y.qq.com/qzone/fcg-bin/fcg_music_delbatchsong.fcg?g_tk=${gtk}`
  const resp = await qqFetchJson<DelResp>(url, cookie, {
    method: 'POST',
    formBody: {
      loginUin: uin,
      hostUin: '0',
      format: 'json',
      inCharset: 'utf8',
      outCharset: 'utf-8',
      notice: '0',
      platform: 'yqq.post',
      needNewCode: '0',
      uin,
      dirid: String(dirId),
      ids: numericId,
      source: '103',
      types: '3',
      formsender: '4',
      flag: '2',
      from: '3',
      utf8: '1',
      g_tk: String(gtk)
    }
  })

  if (resp?.code === 0) return true

  // Secondary legacy endpoint path qzone-music/fcg-bin/fcg_music_delbatchsong.fcg
  const legacyUrl = `https://c.y.qq.com/qzone-music/fcg-bin/fcg_music_delbatchsong.fcg?g_tk=${gtk}`
  const legacyResp = await qqFetchJson<DelResp>(legacyUrl, cookie, {
    method: 'POST',
    formBody: {
      loginUin: uin,
      hostUin: '0',
      format: 'json',
      inCharset: 'utf8',
      outCharset: 'utf-8',
      notice: '0',
      platform: 'yqq.post',
      needNewCode: '0',
      uin,
      dirid: String(dirId),
      ids: numericId,
      source: '103',
      types: '3',
      formsender: '4',
      flag: '2',
      from: '3',
      utf8: '1',
      g_tk: String(gtk)
    }
  })

  return legacyResp?.code === 0
}

export async function manipulateQQMusicPlaylistTracks(
  cookie: string,
  remotePlaylistId: string,
  op: 'add' | 'del',
  trackId: string,
  extraId?: string
): Promise<boolean> {
  if (!cookie.trim() || !remotePlaylistId.trim() || !trackId.trim()) return false
  const dirId = await resolveDirId(remotePlaylistId, cookie)
  if (dirId == null) return false

  if (op === 'add') {
    return addTrackToQQDir(cookie, dirId, trackId)
  }
  return removeTrackFromQQDir(cookie, dirId, trackId, extraId)
}

export async function likeQQMusicTrack(
  cookie: string,
  trackId: string,
  liked: boolean,
  extraId?: string
): Promise<boolean> {
  if (!cookie.trim() || !trackId.trim()) return false
  // dirid 201 is always the user's "我喜欢" favorite songs folder in QQ Music
  if (liked) {
    return addTrackToQQDir(cookie, 201, trackId)
  }
  return removeTrackFromQQDir(cookie, 201, trackId, extraId)
}

export async function renameQQMusicPlaylist(
  cookie: string,
  remotePlaylistId: string,
  newName: string
): Promise<boolean> {
  const uin = extractQQUin(cookie)
  if (uin === '0' || !extractQQAuthKey(cookie) || !newName.trim()) return false

  const dirId = await resolveDirId(remotePlaylistId, cookie)
  if (dirId == null || dirId === 201) return false

  const gtk = getGTK(cookie)
  interface ModDirResp {
    code?: number
  }

  const url = `https://c.y.qq.com/splcloud/fcgi-bin/fcg_music_modsongdir.fcg?g_tk=${gtk}`
  const resp = await qqFetchJson<ModDirResp>(url, cookie, {
    method: 'POST',
    formBody: {
      loginUin: uin,
      hostUin: '0',
      format: 'json',
      inCharset: 'utf8',
      outCharset: 'utf-8',
      notice: '0',
      platform: 'yqq.post',
      needNewCode: '0',
      uin,
      dirid: String(dirId),
      dirname: newName.trim(),
      flag: '1',
      formsender: '4',
      utf8: '1',
      g_tk: String(gtk)
    }
  })

  return resp?.code === 0
}
