# Nocturne

Minimalist dual-source desktop music player for **NetEase Cloud Music** and **QQ Music** on Windows.

![Nocturne Preview](./preview.png)

## Highlights
- **Unified Dual-Source Experience**: Sign in with your own NetEase Cloud Music & QQ Music accounts via official QR login; search both libraries together, browse daily recommendations & private roam, and keep your playlists in sync.
- **Smart Cross-Platform Fallback**: When a track is unavailable or limited to a 30-second preview on one platform, Nocturne automatically looks up a verified match on the other platform (with one-click manual source switching).
- **Distraction-Free Minimalist Design**: Zero comments, zero social clutter, calibrated warm-balanced ambient cover glow, 72px flush-progress player bar, smoky translucent glass drawers & modals.
- **Immersive & Floating Lyrics**: Full-screen word-by-word moonlight sweep lyrics with depth-of-field blur, plus a transparent click-through desktop floating lyrics bar (`Ctrl+Alt+L` lock/unlock).

## Quick Start (Windows)

### Option 1: Portable Release (No Python Required)
Download `Nocturne-Windows-Portable.zip` from Releases, extract it anywhere, and double-click **`Nocturne.exe`**.

### Option 2: Run from Source
Requires Python 3.11+ on Windows (uses built-in Edge WebView2):
```powershell
pip install pywebview fastapi uvicorn httpx pystray pillow
python desktop/app_host.py
```
Or double-click `Nocturne.vbs` (windowless) / `Nocturne.bat`.

## Privacy Note
Your login sessions, cookies, and local playlists are stored strictly on your own machine under `%USERPROFILE%\.nocturne\`. Nothing is sent to any third-party server.
