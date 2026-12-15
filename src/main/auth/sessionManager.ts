import {
  BrowserWindow,
  session,
  type Cookie,
  type Event as ElectronEvent,
  type Session
} from 'electron'
import type { AccountStatus, PlatformId } from '../../shared/types'

const PARTITION_MAP: Record<PlatformId, string> = {
  netease: 'persist:netease',
  qqmusic: 'persist:qqmusic'
}

const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

const NETEASE_AUTH_COOKIE_KEYS = new Set(['MUSIC_U'])
const QQ_AUTH_COOKIE_KEYS = new Set(['qm_keyst', 'qqmusic_key', 'wxuin', 'uin', 'p_skey'])

function deleteHeaderCaseInsensitive(headers: Record<string, string>, targetKey: string): void {
  const lower = targetKey.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      delete headers[key]
    }
  }
}

function getHeaderCaseInsensitive(
  headers: Record<string, string>,
  targetKey: string
): string | undefined {
  const lower = targetKey.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      return headers[key]
    }
  }
  return undefined
}

function isDomainMatch(hostname: string, rootDomain: string): boolean {
  const cleanHost = hostname.toLowerCase()
  const cleanRoot = rootDomain.toLowerCase()
  return cleanHost === cleanRoot || cleanHost.endsWith(`.${cleanRoot}`)
}

function isOAuthLoginHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return (
    h.includes('ptlogin2.qq.com') ||
    h.includes('graph.qq.com') ||
    h.includes('open.weixin.qq.com') ||
    h.includes('wx.qq.com') ||
    h.includes('ssl.ptlogin2.qq.com')
  )
}

export class SessionManager {
  private readonly activeLoginWindows = new Map<PlatformId, BrowserWindow>()
  private readonly activeLoginPromises = new Map<PlatformId, Promise<AccountStatus>>()
  private headersConfigured = false

  getPartitionName(platform: PlatformId): string {
    return PARTITION_MAP[platform]
  }

  getPlatformSession(platform: PlatformId): Session {
    return session.fromPartition(this.getPartitionName(platform))
  }

  /**
   * Injects anti-hotlink Referer & Origin headers onto defaultSession and both platform
   * persistent sessions so renderer <audio> streams and <img> album covers never hit 403.
   */
  configureAntiHotlinkHeaders(): void {
    if (this.headersConfigured) return
    this.headersConfigured = true

    const targetSessions: Array<{ sess: Session; isDefault: boolean }> = [
      { sess: session.defaultSession, isDefault: true },
      { sess: this.getPlatformSession('netease'), isDefault: false },
      { sess: this.getPlatformSession('qqmusic'), isDefault: false }
    ]

    const filter = {
      urls: ['*://*.163.com/*', '*://*.126.net/*', '*://*.qq.com/*', '*://*.gtimg.cn/*']
    }

    for (const { sess, isDefault } of targetSessions) {
      sess.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
        const requestHeaders: Record<string, string> = { ...details.requestHeaders }

        try {
          const parsed = new URL(details.url)
          const host = parsed.hostname.toLowerCase()

          if (isDomainMatch(host, '163.com') || isDomainMatch(host, '126.net')) {
            deleteHeaderCaseInsensitive(requestHeaders, 'referer')
            requestHeaders['Referer'] = 'https://music.163.com/'
          } else if (isDomainMatch(host, 'qq.com') || isDomainMatch(host, 'gtimg.cn')) {
            const existingReferer = getHeaderCaseInsensitive(requestHeaders, 'referer') || ''
            // Inside the official QR login partition window, preserve internal ptlogin2/OAuth
            // iframe referers so Tencent's QR polling state machine validates smoothly.
            const keepInternalOAuthHeaders =
              !isDefault &&
              isOAuthLoginHost(host) &&
              existingReferer.startsWith('https://') &&
              (existingReferer.includes('.qq.com') || existingReferer.includes('.weixin.qq.com'))

            if (!keepInternalOAuthHeaders) {
              deleteHeaderCaseInsensitive(requestHeaders, 'referer')
              deleteHeaderCaseInsensitive(requestHeaders, 'origin')
              requestHeaders['Referer'] = 'https://y.qq.com/'
              requestHeaders['Origin'] = 'https://y.qq.com'
            }
          }
        } catch {
          // Proceed with unmodified headers if URL parsing fails
        }

        callback({ requestHeaders })
      })
    }
  }

  /**
   * Serializes all cookies in the platform partition into `k=v; k2=v2` format.
   * When duplicate cookie names exist across root/sub-domains, prioritizes the music subdomain.
   */
  async getCookieString(platform: PlatformId): Promise<string> {
    const partSession = this.getPlatformSession(platform)
    const cookies = await partSession.cookies.get({})
    if (!cookies || cookies.length === 0) return ''

    const preferredDomain = platform === 'netease' ? 'music.163.com' : 'y.qq.com'
    const chosen = new Map<string, Cookie>()

    for (const cookie of cookies) {
      if (!cookie.name || cookie.value === undefined) continue
      const existing = chosen.get(cookie.name)
      if (!existing) {
        chosen.set(cookie.name, cookie)
        continue
      }
      const cleanDomain = (cookie.domain || '').replace(/^\./, '').toLowerCase()
      if (cleanDomain === preferredDomain && cookie.value) {
        chosen.set(cookie.name, cookie)
      }
    }

    const pairs: string[] = []
    for (const [name, cookie] of chosen.entries()) {
      pairs.push(`${name}=${cookie.value}`)
    }
    return pairs.join('; ')
  }

  /**
   * Opens an isolated dark official QR login window bound to the platform's persistent session.
   * Automatically detects auth cookies, verifies account status, and closes 400ms after login.
   */
  async openOfficialQrLogin(
    platform: PlatformId,
    parentWin: BrowserWindow | null,
    checkStatus: () => Promise<AccountStatus>
  ): Promise<AccountStatus> {
    const existingWin = this.activeLoginWindows.get(platform)
    const existingPromise = this.activeLoginPromises.get(platform)
    if (existingWin && !existingWin.isDestroyed() && existingPromise) {
      if (existingWin.isMinimized()) existingWin.restore()
      existingWin.focus()
      return existingPromise
    }

    const loginPromise = new Promise<AccountStatus>((resolve) => {
      const partition = this.getPartitionName(platform)
      const partSession = this.getPlatformSession(platform)
      const isNetease = platform === 'netease'

      const loginWin = new BrowserWindow({
        width: 480,
        height: 620,
        parent: parentWin && !parentWin.isDestroyed() ? parentWin : undefined,
        modal: false,
        show: false,
        backgroundColor: '#0B0D12',
        autoHideMenuBar: true,
        minimizable: false,
        maximizable: false,
        title: isNetease ? '连接网易云音乐 · 官方扫码' : '连接 QQ 音乐 · 官方扫码',
        webPreferences: {
          partition,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true
        }
      })

      loginWin.setMenuBarVisibility(false)
      loginWin.webContents.setUserAgent(DESKTOP_CHROME_UA)

      // Keep OAuth popups (e.g. WeChat / QQ Quick Login redirects) inside the same partition
      loginWin.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith('https://') || url.startsWith('http://')) {
          loginWin.loadURL(url).catch(() => undefined)
        }
        return { action: 'deny' }
      })

      this.activeLoginWindows.set(platform, loginWin)

      let settled = false
      let verifyInFlight = false
      let debounceTimer: ReturnType<typeof setTimeout> | null = null
      let autoCloseTimer: ReturnType<typeof setTimeout> | null = null

      const cleanupListeners = (): void => {
        partSession.cookies.removeListener('changed', handleCookieChanged)
        clearInterval(pollTimer)
        if (debounceTimer) {
          clearTimeout(debounceTimer)
          debounceTimer = null
        }
      }

      const finishAndResolve = (status: AccountStatus, closeWindow: boolean): void => {
        if (settled) return
        settled = true
        cleanupListeners()
        this.activeLoginWindows.delete(platform)
        this.activeLoginPromises.delete(platform)

        if (closeWindow) {
          autoCloseTimer = setTimeout(() => {
            if (!loginWin.isDestroyed()) {
              loginWin.close()
            }
            resolve(status)
          }, 400)
        } else {
          if (autoCloseTimer) {
            clearTimeout(autoCloseTimer)
            autoCloseTimer = null
          }
          resolve(status)
        }
      }

      const verifyAccountLogin = async (): Promise<void> => {
        if (settled || verifyInFlight) return
        verifyInFlight = true
        try {
          const status = await checkStatus()
          if (status.loggedIn) {
            finishAndResolve(status, true)
          }
        } catch {
          // Ignore transient network errors while user is scanning QR
        } finally {
          verifyInFlight = false
        }
      }

      const scheduleVerification = (delayMs = 320): void => {
        if (settled) return
        if (debounceTimer) clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => {
          void verifyAccountLogin()
        }, delayMs)
      }

      const handleCookieChanged = (
        _event: ElectronEvent,
        cookie: Cookie,
        _cause: string,
        removed: boolean
      ): void => {
        if (removed || settled) return
        const watchSet = isNetease ? NETEASE_AUTH_COOKIE_KEYS : QQ_AUTH_COOKIE_KEYS
        if (watchSet.has(cookie.name) && cookie.value) {
          scheduleVerification(280)
        }
      }

      partSession.cookies.on('changed', handleCookieChanged)

      // Gentle periodic check in case cookies already landed during multi-hop redirect
      const pollTimer = setInterval(() => {
        void verifyAccountLogin()
      }, 2400)

      loginWin.once('ready-to-show', () => {
        if (!loginWin.isDestroyed()) {
          loginWin.show()
          loginWin.focus()
        }
      })

      loginWin.webContents.on('did-finish-load', () => {
        if (loginWin.isDestroyed() || settled) return
        const tipText = isNetease
          ? 'NOCTURNE // 请使用网易云音乐 App 扫码登录，成功后将自动返回暗房'
          : 'NOCTURNE // 请点击登录并使用 QQ 或微信官方扫码，成功后将自动返回暗房'

        const helperScript = `
          (() => {
            try {
              if (!document.getElementById('__nocturne_qr_tip')) {
                const bar = document.createElement('div');
                bar.id = '__nocturne_qr_tip';
                bar.textContent = ${JSON.stringify(tipText)};
                bar.style.cssText = [
                  'position:fixed',
                  'top:0',
                  'left:0',
                  'right:0',
                  'z-index:2147483647',
                  'padding:7px 14px',
                  'background:rgba(11,13,18,0.92)',
                  'backdrop-filter:blur(10px)',
                  'color:#E5C07B',
                  'font-size:12px',
                  'letter-spacing:0.4px',
                  'text-align:center',
                  'border-bottom:1px solid rgba(229,192,123,0.22)',
                  'font-family:system-ui,-apple-system,"Segoe UI",sans-serif',
                  'pointer-events:none'
                ].join(';');
                document.body.appendChild(bar);
              }
              ${
                !isNetease
                  ? `
              setTimeout(() => {
                const selectors = [
                  '.top_login__link',
                  '.js_login',
                  'a[data-stat="y_new.top.login"]',
                  '.mod_top_login a'
                ];
                for (const sel of selectors) {
                  const btn = document.querySelector(sel);
                  if (btn && typeof btn.click === 'function') {
                    btn.click();
                    return;
                  }
                }
                const links = Array.from(document.querySelectorAll('a, button, span'));
                const loginLink = links.find((el) => (el.textContent || '').trim() === '登录');
                if (loginLink && typeof loginLink.click === 'function') {
                  loginLink.click();
                }
              }, 650);
              `
                  : ''
              }
            } catch (_) {}
          })();
        `
        loginWin.webContents.executeJavaScript(helperScript).catch(() => undefined)
      })

      loginWin.on('closed', () => {
        if (settled) return
        cleanupListeners()
        this.activeLoginWindows.delete(platform)
        this.activeLoginPromises.delete(platform)
        checkStatus()
          .then((status) => resolve(status))
          .catch(() =>
            resolve({
              platform,
              loggedIn: false
            })
          )
      })

      const targetUrl = isNetease ? 'https://music.163.com/#/login' : 'https://y.qq.com/'
      loginWin.loadURL(targetUrl).catch(() => undefined)
    })

    this.activeLoginPromises.set(platform, loginPromise)
    return loginPromise
  }

  async logout(platform: PlatformId): Promise<void> {
    const activeWin = this.activeLoginWindows.get(platform)
    if (activeWin && !activeWin.isDestroyed()) {
      activeWin.close()
    }

    const partSession = this.getPlatformSession(platform)
    await partSession.clearStorageData()

    try {
      const remaining = await partSession.cookies.get({})
      await Promise.all(
        remaining.map((c) => {
          const cleanDomain = (c.domain || '').replace(/^\./, '')
          const scheme = c.secure ? 'https' : 'http'
          const cookieUrl = `${scheme}://${cleanDomain}${c.path || '/'}`
          return partSession.cookies.remove(cookieUrl, c.name).catch(() => undefined)
        })
      )
    } catch {
      // clearStorageData already cleared cookies in normal cases
    }

    await partSession.flushStorageData()
  }
}
