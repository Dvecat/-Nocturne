import { BrowserWindow, screen } from 'electron'
import { join } from 'path'
import type { DesktopLyricConfig } from '../../shared/types'

const LYRIC_WIN_WIDTH = 860
const LYRIC_WIN_HEIGHT = 150
const BOTTOM_OFFSET_PX = 70

let lyricWindow: BrowserWindow | null = null
let lyricDomReady = false
let latestConfig: DesktopLyricConfig = {
  visible: false,
  locked: false,
  fontSize: 26,
  dualLine: true,
  theme: 'moonlight'
}

export function getLyricWindow(): BrowserWindow | null {
  return lyricWindow && !lyricWindow.isDestroyed() ? lyricWindow : null
}

/**
 * Sets mouse click-through state on the desktop floating lyric window.
 * When `ignore` is true, forwards `mousemove` events so the floating micro-unlock
 * button remains hover-detectable by the renderer.
 */
export function setLyricMouseIgnore(ignore: boolean): void {
  const win = getLyricWindow()
  if (!win) return
  if (ignore) {
    win.setIgnoreMouseEvents(true, { forward: true })
  } else {
    win.setIgnoreMouseEvents(false)
  }
}

/**
 * Applies visibility, always-on-top level, click-through lock, and pushes config
 * to the desktop floating lyric window.
 */
export function applyLyricWindowConfig(cfg: DesktopLyricConfig): void {
  latestConfig = { ...cfg }
  const win = getLyricWindow()
  if (!win) return

  setLyricMouseIgnore(cfg.locked)

  if (cfg.visible) {
    win.setAlwaysOnTop(true, 'screen-saver')
    if (lyricDomReady) {
      if (!win.isVisible()) {
        win.showInactive()
      }
      win.setAlwaysOnTop(true, 'screen-saver')
    }
  } else if (win.isVisible()) {
    win.hide()
  }

  if (lyricDomReady && !win.webContents.isDestroyed()) {
    win.webContents.send('lyric:configUpdated', latestConfig)
  }
}

export function createLyricWindow(initialConfig?: DesktopLyricConfig): BrowserWindow {
  const existing = getLyricWindow()
  if (existing) {
    if (initialConfig) {
      applyLyricWindowConfig(initialConfig)
    }
    return existing
  }

  if (initialConfig) {
    latestConfig = { ...initialConfig }
  }

  const primaryDisplay = screen.getPrimaryDisplay()
  const workArea = primaryDisplay.workArea
  const initialX = Math.round(workArea.x + (workArea.width - LYRIC_WIN_WIDTH) / 2)
  const initialY = Math.max(
    workArea.y,
    Math.round(workArea.y + workArea.height - LYRIC_WIN_HEIGHT - BOTTOM_OFFSET_PX)
  )

  lyricDomReady = false

  const win = new BrowserWindow({
    width: LYRIC_WIN_WIDTH,
    height: LYRIC_WIN_HEIGHT,
    x: initialX,
    y: initialY,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    show: false,
    title: 'NOCTURNE // 桌面歌词',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      webSecurity: true
    }
  })

  lyricWindow = win
  win.setAlwaysOnTop(true, 'screen-saver')
  try {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  } catch {
    // Ignore on platforms where visibleOnFullScreen is unsupported
  }

  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed()) return
    lyricDomReady = true
    applyLyricWindowConfig(latestConfig)
  })

  win.on('closed', () => {
    if (lyricWindow === win) {
      lyricWindow = null
      lyricDomReady = false
    }
  })

  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (rendererUrl) {
    const cleanBase = rendererUrl.replace(/\/$/, '')
    win.loadURL(`${cleanBase}/lyric/index.html`).catch(() => undefined)
  } else {
    win.loadFile(join(__dirname, '../renderer/lyric/index.html')).catch(() => undefined)
  }

  return win
}
