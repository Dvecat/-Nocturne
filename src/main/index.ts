import { app, Menu, nativeImage, Tray } from 'electron'
import * as zlib from 'zlib'
import { SessionManager } from './auth/sessionManager'
import { registerIpc, type RegisteredIpcController } from './ipc/registerIpc'
import { MusicAggregator } from './providers/aggregator'
import { LocalStore } from './storage/localStore'
import {
  createLyricWindow,
  getLyricWindow,
  setLyricMouseIgnore
} from './windows/lyricWin'
import {
  createMainWindow,
  getMainWindow,
  showAndFocusMainWindow
} from './windows/mainWin'

let isQuitting = false
let tray: Tray | null = null

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(computeCrc32(crcInput), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

/**
 * Generates an embedded 32x32 RGBA PNG dataURL depicting a dark obsidian vinyl disc
 * with an anti-aliased champagne crescent moon, avoiding external .ico dependencies.
 */
function createCrescentVinylPngDataUrl(): string {
  const width = 32
  const height = 32
  const stride = 1 + width * 4
  const raw = Buffer.alloc(height * stride)

  const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride
    raw[rowOffset] = 0 // Filter type 0 (None)

    for (let x = 0; x < width; x++) {
      const px = rowOffset + 1 + x * 4
      const dx = x - 15.5
      const dy = y - 15.5
      const dist = Math.hypot(dx, dy)

      // Anti-aliased outer vinyl disc (radius ~14.2)
      const discAlpha = clamp01(14.6 - dist)
      if (discAlpha <= 0) {
        raw[px] = 0
        raw[px + 1] = 0
        raw[px + 2] = 0
        raw[px + 3] = 0
        continue
      }

      // Base obsidian tone (#0E1118) with subtle vinyl rim & groove
      let r = 14
      let g = 17
      let b = 24

      const rimHighlight = clamp01(1 - Math.abs(dist - 13.6) * 1.3) * 0.35
      const grooveHighlight = clamp01(1 - Math.abs(dist - 10.8) * 1.8) * 0.16
      const ringBoost = rimHighlight + grooveHighlight
      r = Math.round(r + ringBoost * 95)
      g = Math.round(g + ringBoost * 105)
      b = Math.round(b + ringBoost * 130)

      // Crescent moon geometry: outer moon circle minus inner shadow circle
      const moonOuterDist = Math.hypot(x - 15.0, y - 15.6)
      const moonCutoutDist = Math.hypot(x - 18.2, y - 13.7)
      const outerCoverage = clamp01(7.6 - moonOuterDist)
      const cutoutMask = clamp01(moonCutoutDist - 6.1)
      const moonBlend = outerCoverage * cutoutMask

      // Champagne moon highlight (#E5C07B -> 229, 192, 123)
      r = Math.round(r * (1 - moonBlend) + 229 * moonBlend)
      g = Math.round(g * (1 - moonBlend) + 192 * moonBlend)
      b = Math.round(b * (1 - moonBlend) + 123 * moonBlend)

      raw[px] = Math.min(255, Math.max(0, r))
      raw[px + 1] = Math.min(255, Math.max(0, g))
      raw[px + 2] = Math.min(255, Math.max(0, b))
      raw[px + 3] = Math.round(discAlpha * 255)
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // 8-bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const compressed = zlib.deflateSync(raw)
  const pngBuffer = Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0))
  ])

  return `data:image/png;base64,${pngBuffer.toString('base64')}`
}

function setupSystemTray(
  localStore: LocalStore,
  ipcController: RegisteredIpcController
): () => void {
  const iconImage = nativeImage
    .createFromDataURL(createCrescentVinylPngDataUrl())
    .resize({ width: 16, height: 16 })

  tray = new Tray(iconImage)
  tray.setToolTip('NOCTURNE // 夜曲 — 双源私人暗房')

  const rebuildTrayMenu = (): void => {
    if (!tray || tray.isDestroyed()) return
    const lyricCfg = localStore.getDesktopLyricConfig()

    const contextMenu = Menu.buildFromTemplate([
      {
        label: '显示主暗房',
        click: () => {
          showAndFocusMainWindow()
        }
      },
      {
        label: '开启/关闭桌面歌词',
        type: 'checkbox',
        checked: lyricCfg.visible,
        click: () => {
          const current = localStore.getDesktopLyricConfig()
          const updated = localStore.updateDesktopLyricConfig({
            visible: !current.visible
          })
          ipcController.broadcastDesktopLyricConfig(updated)
        }
      },
      {
        label: lyricCfg.locked ? '解锁桌面歌词穿透 (当前已锁定)' : '解锁桌面歌词穿透',
        click: () => {
          setLyricMouseIgnore(false)
          const updated = localStore.updateDesktopLyricConfig({
            locked: false,
            visible: true
          })
          ipcController.broadcastDesktopLyricConfig(updated)
        }
      },
      { type: 'separator' },
      {
        label: '退出夜曲',
        click: () => {
          isQuitting = true
          const lyricWin = getLyricWindow()
          if (lyricWin && !lyricWin.isDestroyed()) {
            lyricWin.destroy()
          }
          app.quit()
        }
      }
    ])

    tray.setContextMenu(contextMenu)
  }

  tray.on('click', () => {
    showAndFocusMainWindow()
  })

  rebuildTrayMenu()
  return rebuildTrayMenu
}

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showAndFocusMainWindow()
  })

  app.on('before-quit', () => {
    isQuitting = true
  })

  app.whenReady().then(() => {
    if (process.platform === 'win32') {
      app.setAppUserModelId('com.nocturne.music')
    }

    const localStore = new LocalStore()
    const sessionManager = new SessionManager()
    sessionManager.configureAntiHotlinkHeaders()

    const aggregator = new MusicAggregator(
      (platform) => sessionManager.getCookieString(platform),
      localStore
    )

    let refreshTrayMenu: (() => void) | undefined

    const ipcController = registerIpc({
      aggregator,
      localStore,
      sessionManager,
      getMainWin: getMainWindow,
      getLyricWin: getLyricWindow,
      onLyricConfigChanged: () => {
        refreshTrayMenu?.()
      }
    })

    createMainWindow({
      shouldHideOnClose: () => !isQuitting
    })

    createLyricWindow(localStore.getDesktopLyricConfig())

    refreshTrayMenu = setupSystemTray(localStore, ipcController)

    app.on('activate', () => {
      if (!getMainWindow()) {
        createMainWindow({
          shouldHideOnClose: () => !isQuitting
        })
      } else {
        showAndFocusMainWindow()
      }
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && isQuitting) {
      app.quit()
    }
  })
}
