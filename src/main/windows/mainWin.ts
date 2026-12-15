import { BrowserWindow, shell } from 'electron'
import { join } from 'path'

let mainWindow: BrowserWindow | null = null

export interface CreateMainWindowOptions {
  shouldHideOnClose?: () => boolean
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
}

export function showAndFocusMainWindow(): void {
  const win = getMainWindow()
  if (!win) return
  if (win.isMinimized()) {
    win.restore()
  }
  if (!win.isVisible()) {
    win.show()
  }
  win.focus()
}

export function createMainWindow(options?: CreateMainWindowOptions): BrowserWindow {
  const existing = getMainWindow()
  if (existing) {
    return existing
  }

  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1020,
    minHeight: 660,
    frame: false,
    backgroundColor: '#07080B',
    show: false,
    title: 'NOCTURNE // 夜曲',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      webSecurity: true
    }
  })

  mainWindow = win

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) {
      win.show()
      win.focus()
    }
  })

  win.on('close', (event) => {
    if (options?.shouldHideOnClose?.()) {
      event.preventDefault()
      win.hide()
    }
  })

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null
    }
  })

  win.webContents.setWindowOpenHandler((details) => {
    if (details.url.startsWith('https://') || details.url.startsWith('http://')) {
      shell.openExternal(details.url).catch(() => undefined)
    }
    return { action: 'deny' }
  })

  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (rendererUrl) {
    const cleanBase = rendererUrl.replace(/\/$/, '')
    win.loadURL(`${cleanBase}/main/index.html`).catch(() => undefined)
  } else {
    win.loadFile(join(__dirname, '../renderer/main/index.html')).catch(() => undefined)
  }

  return win
}
