"""Nocturne desktop host: FastAPI + pywebview (WebView2) three-window shell."""

from __future__ import annotations

import asyncio
import ctypes
import hashlib
import json
import os
import socket
import sys
import threading
import time
import urllib.request
from ctypes import wintypes
from pathlib import Path

ROOT = (
    Path(getattr(sys, "_MEIPASS"))
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS")
    else Path(__file__).resolve().parent.parent
)
APP_HOME = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else ROOT
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

DATA_DIR = Path.home() / ".nocturne"
DATA_DIR.mkdir(parents=True, exist_ok=True)

# 每个安装目录用独立的 WebView2 数据目录和单实例互斥量，
# 这样新旧副本可以并存，也不会再出现 WebView2 0x800700AA（资源在使用中）的白窗。
INSTALL_TAG = hashlib.sha1(str(APP_HOME).encode("utf-8")).hexdigest()[:8]
UI_MUTEX_NAME = "Local\\NocturnePlayer_" + INSTALL_TAG
WEBVIEW_DIR = DATA_DIR / ("webview-" + INSTALL_TAG)
INSTANCE_FILE = DATA_DIR / ("instance-" + INSTALL_TAG + ".json")
if sys.stdout is None or sys.stderr is None or "--log" in sys.argv:
    _log = open(DATA_DIR / "host.log", "a", encoding="utf-8", buffering=1)
    sys.stdout = sys.stderr = _log

import httpx  # noqa: E402
import uvicorn  # noqa: E402
import webview  # noqa: E402
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect  # noqa: E402
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, Response, StreamingResponse  # noqa: E402

from desktop.providers import CHROME_UA, dual_engine  # noqa: E402
from desktop.store import vault_store  # noqa: E402
from desktop.tsx_loader import read_source, render_page  # noqa: E402

VENDOR = ROOT / "desktop" / "vendor"
MAIN_TITLE = "Nocturne"
LYRIC_TITLE = "Nocturne Lyrics"
LYRIC_H, LYRIC_BOTTOM_GAP = 144, 70


def _lyric_width() -> int:
    """Compact lyric window: about 30% of screen width, clamped to 480-680px."""
    return max(480, min(680, int(user32.GetSystemMetrics(0) * 0.3)))
user32 = ctypes.windll.user32
user32.SetWindowPos.argtypes = (wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT)
user32.SetWindowPos.restype = wintypes.BOOL
HWND_TOPMOST = -1
SWP_NOSIZE, SWP_NOMOVE, SWP_NOACTIVATE = 0x0001, 0x0002, 0x0010
WS_EX_TOPMOST = 0x8

app = FastAPI()
state: dict = {
    "port": 0, "main": None, "lyric": None, "maximized": False, "locked_poller": False,
    "lock_hover_ts": 0.0, "cover_colors": {},
}
clients: set[WebSocket] = set()
_tray_icon = None


# ----------------------------------------------------------------------------
# Static / loader routes
# ----------------------------------------------------------------------------
@app.get("/app/{kind}", response_class=HTMLResponse)
async def app_page(kind: str):
    return HTMLResponse(render_page(kind), headers={"Cache-Control": "no-store"})


@app.get("/bridge.js")
async def bridge_js():
    return Response((ROOT / "desktop" / "bridge.js").read_text(encoding="utf-8"),
                    media_type="application/javascript", headers={"Cache-Control": "no-store"})


@app.get("/vendor/{name}")
async def vendor(name: str):
    p = (VENDOR / name).resolve()
    if p.parent != VENDOR.resolve() or not p.is_file():
        return PlainTextResponse("not found", status_code=404)
    return Response(p.read_bytes(), media_type="application/javascript")


@app.get("/src/{rel:path}")
async def src_file(rel: str):
    text = read_source(rel)
    if text is None:
        return PlainTextResponse("not found", status_code=404)
    return Response(text, media_type="text/plain; charset=utf-8", headers={"Cache-Control": "no-store"})


@app.post("/api/log")
async def client_log(request: Request):
    print("[client]", (await request.body()).decode("utf-8", "replace"), flush=True)
    return {"ok": True}


# ----------------------------------------------------------------------------
# Audio proxy (adds Referer, forwards Range)
# ----------------------------------------------------------------------------
@app.get("/api/proxy/audio")
async def proxy_audio(request: Request, target: str, platform: str = "netease"):
    if not target.startswith(("http://", "https://")):
        return PlainTextResponse("bad target", status_code=400)
    headers = {
        "User-Agent": CHROME_UA,
        "Referer": "https://music.163.com/" if platform == "netease" else "https://y.qq.com/",
    }
    if request.headers.get("range"):
        headers["Range"] = request.headers["range"]
    client = httpx.AsyncClient(timeout=httpx.Timeout(15.0, read=60.0), follow_redirects=True)
    try:
        upstream = await client.send(client.build_request("GET", target, headers=headers), stream=True)
    except Exception as exc:  # noqa: BLE001
        await client.aclose()
        return PlainTextResponse(f"upstream error: {exc}", status_code=502)

    async def body():
        try:
            async for chunk in upstream.aiter_raw():
                yield chunk
        except Exception as exc:  # noqa: BLE001
            # 音频 CDN 偶尔在曲尾提前断开；记一行即可，不要在日志里抛整段堆栈。
            print("[proxy] audio stream ended early: %r" % (exc,), flush=True)
        finally:
            await upstream.aclose()
            await client.aclose()

    # Do not forward content-length: upstream CDNs occasionally drop the last
    # chunk, which makes uvicorn raise "Response content shorter than Content-Length".
    out = {k: upstream.headers[k] for k in ("content-range", "accept-ranges") if k in upstream.headers}
    out.setdefault("accept-ranges", "bytes")
    out["access-control-allow-origin"] = "*"
    return StreamingResponse(body(), status_code=upstream.status_code, headers=out,
                             media_type=upstream.headers.get("content-type", "audio/mpeg"))


# ----------------------------------------------------------------------------
# WebSocket hub
# ----------------------------------------------------------------------------
async def broadcast(msg_type: str, payload) -> None:
    text = json.dumps({"type": msg_type, "payload": payload}, ensure_ascii=False)
    for c in list(clients):
        try:
            await c.send_text(text)
        except Exception:  # noqa: BLE001
            clients.discard(c)


@app.websocket("/ws")
async def ws_endpoint(sock: WebSocket):
    await sock.accept()
    clients.add(sock)
    try:
        while True:
            text = await sock.receive_text()
            for c in list(clients):
                if c is not sock:
                    try:
                        await c.send_text(text)
                    except Exception:  # noqa: BLE001
                        clients.discard(c)
    except WebSocketDisconnect:
        pass
    except Exception:  # noqa: BLE001
        pass
    finally:
        clients.discard(sock)


# ----------------------------------------------------------------------------
# Win32 helpers (drag, click-through)
# ----------------------------------------------------------------------------
GWL_EXSTYLE = -20
WS_EX_TRANSPARENT = 0x20
WS_EX_LAYERED = 0x80000
WS_EX_TOOLWINDOW = 0x80


class _Pt(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


class _Rect(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long), ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


def _hwnd(title: str) -> int:
    return user32.FindWindowW(None, title)


def _set_click_through(hwnd: int, on: bool) -> None:
    if not hwnd:
        return
    style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
    style |= WS_EX_LAYERED | WS_EX_TOOLWINDOW
    style = (style | WS_EX_TRANSPARENT) if on else (style & ~WS_EX_TRANSPARENT)
    user32.SetWindowLongW(hwnd, GWL_EXSTYLE, style)
    _ensure_topmost(hwnd)


def _ensure_topmost(hwnd: int) -> None:
    """Keep the floating lyric pinned above normal windows (WS_EX_TOPMOST)."""
    if not hwnd:
        return
    try:
        if user32.GetWindowLongW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST:
            return
        user32.SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE)
    except Exception:  # noqa: BLE001
        pass


LOCK_BUTTON_SIZE = 26
LOCK_BUTTON_TOP = 10


def _lyric_poller() -> None:
    """While locked, keep the lyric click-through except over the tiny unlock button."""
    last = None
    while True:
        time.sleep(0.1)
        cfg = vault_store.get_desktop_lyric_config()
        hwnd = _win_hwnd("lyric") if state["lyric"] else 0
        if not hwnd:
            continue
        _ensure_topmost(hwnd)
        if not (cfg.get("visible") and cfg.get("locked")):
            if last is not False:
                _set_click_through(hwnd, False)
                last = False
            continue
        pt, rc = _Pt(), _Rect()
        user32.GetCursorPos(ctypes.byref(pt))
        user32.GetWindowRect(hwnd, ctypes.byref(rc))
        cx = (rc.left + rc.right) // 2
        half = LOCK_BUTTON_SIZE // 2
        on_button = (
            cx - half - 2 <= pt.x <= cx + half + 2
            and rc.top + LOCK_BUTTON_TOP - 2 <= pt.y <= rc.top + LOCK_BUTTON_TOP + LOCK_BUTTON_SIZE + 2
        )
        want = not on_button
        if want != last:
            _set_click_through(hwnd, want)
            last = want


def _win_hwnd(target: str) -> int:
    win = state["lyric"] if target == "lyric" else state["main"]
    try:
        h = int(win.native.Handle.ToInt64())
        if h:
            return h
    except Exception:  # noqa: BLE001
        pass
    return _hwnd(LYRIC_TITLE if target == "lyric" else MAIN_TITLE)


def _drag_loop(hwnd: int) -> None:
    """Follow the cursor while the left button is held (independent of WebView mouse capture)."""
    VK_LBUTTON = 0x01
    flags = 0x1 | 0x4 | 0x10  # SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE
    pt0, rc0 = _Pt(), _Rect()
    user32.GetCursorPos(ctypes.byref(pt0))
    user32.GetWindowRect(hwnd, ctypes.byref(rc0))
    if user32.IsZoomed(hwnd):
        # 从最大化状态开始拖：先还原，把窗口挪到光标下方再继续拖
        wide = max(rc0.right - rc0.left, 1)
        ratio = (pt0.x - rc0.left) / float(wide)
        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
        time.sleep(0.06)
        restored = _Rect()
        user32.GetWindowRect(hwnd, ctypes.byref(restored))
        left = int(pt0.x - (restored.right - restored.left) * ratio)
        user32.SetWindowPos(hwnd, 0, left, int(pt0.y - 18), 0, 0, flags)
        state["maximized"] = False
        user32.GetCursorPos(ctypes.byref(pt0))
        user32.GetWindowRect(hwnd, ctypes.byref(rc0))
    deadline = time.time() + 30
    while user32.GetAsyncKeyState(VK_LBUTTON) & 0x8000 and time.time() < deadline:
        pt = _Pt()
        user32.GetCursorPos(ctypes.byref(pt))
        user32.SetWindowPos(hwnd, 0, rc0.left + pt.x - pt0.x, rc0.top + pt.y - pt0.y, 0, 0, flags)
        time.sleep(0.008)


@app.post("/api/win/drag")
async def win_drag(target: str = "main"):
    hwnd = _win_hwnd(target)
    if hwnd:
        threading.Thread(target=_drag_loop, args=(hwnd,), daemon=True).start()
    return {"ok": bool(hwnd)}


def _resize_loop(hwnd: int, edge: str, lock_aspect: bool) -> None:
    """Smooth 8-direction frameless window resize; corner drags lock aspect ratio smoothly."""
    VK_LBUTTON = 0x01
    MIN_W, MIN_H = 640, 460
    flags = 0x4 | 0x10  # SWP_NOZORDER | SWP_NOACTIVATE
    if user32.IsZoomed(hwnd):
        return
    pt0, rc0 = _Pt(), _Rect()
    user32.GetCursorPos(ctypes.byref(pt0))
    user32.GetWindowRect(hwnd, ctypes.byref(rc0))
    w0 = max(MIN_W, rc0.right - rc0.left)
    h0 = max(MIN_H, rc0.bottom - rc0.top)
    ratio = w0 / float(h0)
    has_w = "w" in edge
    has_e = "e" in edge
    has_n = "n" in edge
    has_s = "s" in edge
    is_corner = (has_w or has_e) and (has_n or has_s)
    sw, sh = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    max_w = max(MIN_W, sw)
    max_h = max(MIN_H, sh)
    deadline = time.time() + 30
    while user32.GetAsyncKeyState(VK_LBUTTON) & 0x8000 and time.time() < deadline:
        pt = _Pt()
        user32.GetCursorPos(ctypes.byref(pt))
        dx = pt.x - pt0.x
        dy = pt.y - pt0.y

        if lock_aspect and is_corner:
            # Smooth diagonal projection: zero abrupt jump when crossing 45 degrees
            grow_x = -dx if has_w else dx
            grow_y = -dy if has_n else dy
            scale_h = (grow_x * ratio + grow_y) / (ratio * ratio + 1.0)
            new_h = max(MIN_H, min(max_h, int(round(h0 + scale_h))))
            new_w = int(round(new_h * ratio))
            if new_w < MIN_W:
                new_w = MIN_W
                new_h = int(round(new_w / ratio))
            elif new_w > max_w:
                new_w = max_w
                new_h = int(round(new_w / ratio))
        else:
            new_w = w0 - dx if has_w else (w0 + dx if has_e else w0)
            new_h = h0 - dy if has_n else (h0 + dy if has_s else h0)
            new_w = max(MIN_W, min(max_w, int(new_w)))
            new_h = max(MIN_H, min(max_h, int(new_h)))

        new_x = rc0.right - new_w if has_w else rc0.left
        new_y = rc0.bottom - new_h if has_n else rc0.top
        user32.SetWindowPos(hwnd, 0, int(new_x), int(new_y), int(new_w), int(new_h), flags)
        time.sleep(0.008)


@app.post("/api/win/resize")
async def win_resize(edge: str = "se", aspect: int = 1):
    clean_edge = edge.lower().strip()
    if clean_edge not in ("n", "s", "e", "w", "ne", "nw", "se", "sw"):
        return {"ok": False}
    hwnd = _win_hwnd("main")
    if hwnd:
        threading.Thread(
            target=_resize_loop, args=(hwnd, clean_edge, bool(aspect)), daemon=True
        ).start()
    return {"ok": bool(hwnd)}


@app.get("/api/win/debug")
async def win_debug(target: str = "main", dx: int = 0, dy: int = 0):
    hwnd = _win_hwnd(target)
    rc = _Rect()
    user32.GetWindowRect(hwnd, ctypes.byref(rc))
    if dx or dy:
        user32.SetWindowPos(hwnd, 0, rc.left + dx, rc.top + dy, 0, 0, 0x1 | 0x4 | 0x10)
        user32.GetWindowRect(hwnd, ctypes.byref(rc))
    return {"hwnd": hwnd, "rect": [rc.left, rc.top, rc.right, rc.bottom]}


# ----------------------------------------------------------------------------
# Login window
# ----------------------------------------------------------------------------
def _cookie_string(win) -> str:
    parts: dict[str, str] = {}
    try:
        for sc in win.get_cookies() or []:
            for key, morsel in sc.items():
                parts[key] = morsel.value
    except Exception as exc:  # noqa: BLE001
        print("get_cookies failed:", exc, flush=True)
    return "; ".join(f"{k}={v}" for k, v in parts.items())


async def open_login(platform: str):
    if platform not in ("netease", "qqmusic"):
        raise ValueError("unknown platform")
    url = "https://music.163.com/#/login" if platform == "netease" else "https://y.qq.com/"
    title = "连接网易云音乐 · 官方扫码" if platform == "netease" else "连接 QQ 音乐 · 官方扫码"
    closed = threading.Event()
    win = webview.create_window(title, url, width=500, height=680, background_color="#0B0D12")
    win.events.closed += lambda: closed.set()
    keys = ("MUSIC_U",) if platform == "netease" else ("qm_keyst", "qqmusic_key")

    deadline = time.time() + 300
    while time.time() < deadline and not closed.is_set():
        await asyncio.sleep(1.5)
        raw = await asyncio.to_thread(_cookie_string, win)
        have = {p.split("=", 1)[0].strip() for p in raw.split(";") if "=" in p}
        if any(k in have for k in keys):
            vault_store.set_cookie(platform, raw)
            await asyncio.sleep(0.4)
            try:
                win.destroy()
            except Exception:  # noqa: BLE001
                pass
            break
    else:
        if not closed.is_set():
            try:
                win.destroy()
            except Exception:  # noqa: BLE001
                pass
    accounts = await dual_engine.get_accounts()
    await broadcast("accounts", accounts)
    return accounts[platform]


# ----------------------------------------------------------------------------
# RPC
# ----------------------------------------------------------------------------
def _apply_lyric_config(cfg: dict) -> None:
    win = state["lyric"]
    if not win:
        return
    try:
        if cfg.get("visible"):
            win.show()
            _ensure_topmost(_win_hwnd("lyric"))
        else:
            win.hide()
    except Exception as exc:  # noqa: BLE001
        print("lyric window toggle failed:", exc, flush=True)


async def dispatch(method: str, a: list):
    e = dual_engine
    if method == "windowControl":
        win = state["main"]
        if a[0] == "minimize":
            win.minimize()
        elif a[0] == "maximize":
            hwnd = _win_hwnd("main")
            zoomed = bool(hwnd and user32.IsZoomed(hwnd))
            (win.restore if zoomed else win.maximize)()
            state["maximized"] = not zoomed
        elif a[0] == "close":
            # 点击关闭按钮直接彻底退出并停止播放，不再留在后台放歌
            _quit_app_soon()
        return None
    if method == "getAccounts":
        return await e.get_accounts()
    if method == "openLoginWindow":
        return await open_login(a[0])
    if method == "logout":
        vault_store.clear_cookie(a[0])
        await broadcast("accounts", await e.get_accounts())
        return None
    if method == "search":
        return await e.search(a[0], a[1] if len(a) > 1 else "merged")
    if method == "getRecommendations":
        platform = a[0] if a and isinstance(a[0], str) and a[0] in ("netease", "qqmusic") else None
        refresh = bool(a[1]) if len(a) > 1 else False
        return await e.get_recommendations(platform, refresh)
    if method == "getRoamTracks":
        platform = a[0] if a and isinstance(a[0], str) else "netease"
        exclude = a[1] if len(a) > 1 and isinstance(a[1], list) else []
        limit = a[2] if len(a) > 2 else 9
        return await e.get_roam_tracks(platform, exclude, limit)
    if method == "resolvePlayback":
        return await e.resolve_playback(a[0])
    if method == "getAlternativeCandidates":
        return await e.get_alternative_candidates(a[0])
    if method == "setManualOverride":
        vault_store.set_manual_override(a[0], a[1])
        return None
    if method == "getLyrics":
        return await e.get_lyrics(a[0])
    if method == "getPlaylists":
        return await e.get_playlists()
    if method == "getPlaylistDetail":
        return await e.get_playlist_detail(a[0])
    if method == "createMixedPlaylist":
        return vault_store.create_mixed_playlist(a[0], a[1] if len(a) > 1 else None)
    if method == "renamePlaylist":
        return await e.rename_playlist(a[0], a[1])
    if method == "deletePlaylist":
        return await e.delete_playlist(a[0])
    if method == "addTrackToPlaylist":
        return await e.add_track_to_playlist(a[0], a[1])
    if method == "removeTrackFromPlaylist":
        return await e.remove_track_from_playlist(a[0], a[1])
    if method == "toggleLike":
        res = await e.toggle_like(a[0], bool(a[1]))
        res.setdefault("likedUids", vault_store.get_liked_uids())
        return res
    if method == "getLikedUids":
        return vault_store.get_liked_uids()
    if method == "getDesktopLyricConfig":
        return vault_store.get_desktop_lyric_config()
    if method == "updateDesktopLyricConfig":
        cfg = vault_store.update_desktop_lyric_config(a[0] or {})
        _apply_lyric_config(cfg)
        await broadcast("lyricConfig", cfg)
        return cfg
    if method == "setLyricWindowMouseIgnore":
        return None  # click-through is driven by the native poller
    raise ValueError(f"unknown method: {method}")


@app.post("/api/rpc/{method}")
async def rpc(method: str, request: Request):
    try:
        args = await request.json()
        return JSONResponse({"result": await dispatch(method, args if isinstance(args, list) else [args])})
    except Exception as exc:  # noqa: BLE001
        print(f"[rpc:{method}] {type(exc).__name__}: {exc}", flush=True)
        return JSONResponse({"error": f"{type(exc).__name__}: {exc}"}, status_code=500)


# ----------------------------------------------------------------------------
# Boot
# ----------------------------------------------------------------------------
def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _windows_of_pid(pid: int, visible_only: bool = True) -> list[int]:
    found: list[int] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def _cb(hwnd, _lparam):
        wpid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(wpid))
        if wpid.value == pid and (not visible_only or user32.IsWindowVisible(hwnd)):
            found.append(int(hwnd))
        return True

    user32.EnumWindows(_cb, 0)
    return found


def _focus_existing_instance() -> bool:
    try:
        info = json.loads(INSTANCE_FILE.read_text(encoding="utf-8"))
        pid = int(info.get("pid") or 0)
        port = int(info.get("port") or 0)
    except Exception:  # noqa: BLE001
        return False
    if pid <= 0:
        return False
    # 只在「自己桌面上确实有这个进程的窗口」时才认它是同桌面实例；
    # 否则（比如别的桌面的影子实例）宁可新开一个可用的。
    wins = _windows_of_pid(pid, visible_only=False)
    if not wins:
        return False
    if port:
        # 主窗口可能已被「收进后台」，用本地 API 唤醒它
        try:
            req = urllib.request.Request(
                "http://127.0.0.1:%d/api/instance/activate" % port, data=b"{}", method="POST")
            urllib.request.urlopen(req, timeout=2).read()
            return True
        except Exception:  # noqa: BLE001
            pass
    for h in wins:
        try:
            user32.ShowWindow(h, 9)  # SW_RESTORE
            user32.SetForegroundWindow(h)
        except Exception:  # noqa: BLE001
            pass
    return True


def _claim_single_instance() -> bool:
    kernel32 = ctypes.windll.kernel32
    kernel32.CreateMutexW.argtypes = (ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR)
    kernel32.CreateMutexW.restype = wintypes.HANDLE
    handle = kernel32.CreateMutexW(None, False, UI_MUTEX_NAME)
    if kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
        if handle:
            kernel32.CloseHandle(wintypes.HANDLE(handle))
        return False
    state["_mutex"] = handle
    return True


_tray_icon = None


def _start_tray() -> None:
    """Windows 托盘图标：主窗口关闭后仍可从这里唤回、切换桌面歌词或退出。"""
    global _tray_icon
    try:
        import pystray
        from PIL import Image
    except Exception as exc:  # noqa: BLE001
        print("[tray] pystray unavailable:", exc, flush=True)
        return
    icon_path = ROOT / "nocturne.ico"
    try:
        image = Image.open(icon_path).convert("RGBA") if icon_path.exists() else None
    except Exception:  # noqa: BLE001
        image = None
    if image is None:
        image = Image.new("RGBA", (64, 64), (24, 34, 62, 255))
    port = state["port"]

    def _post(path: str) -> None:
        try:
            req = urllib.request.Request(
                "http://127.0.0.1:%d%s" % (port, path), data=b"{}", method="POST")
            urllib.request.urlopen(req, timeout=3).read()
        except Exception as exc:  # noqa: BLE001
            print("[tray] action failed:", exc, flush=True)

    try:
        menu = pystray.Menu(
            pystray.MenuItem("打开主界面", lambda *_: _post("/api/instance/activate"), default=True),
            pystray.MenuItem("显示 / 隐藏桌面歌词", lambda *_: _post("/api/instance/toggle-lyric")),
            pystray.MenuItem("解锁桌面歌词", lambda *_: _post("/api/instance/unlock-lyric")),
            pystray.MenuItem("重置歌词居中", lambda *_: _post("/api/instance/reset-lyric")),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("退出 NOCTURNE", lambda *_: _post("/api/instance/quit")),
        )
        _tray_icon = pystray.Icon("nocturne", image, "Nocturne · Ctrl+Alt+L 切换歌词锁定", menu)
        threading.Thread(target=_tray_icon.run, name="tray", daemon=True).start()
        print("[tray] icon started", flush=True)
    except Exception as exc:  # noqa: BLE001
        print("[tray] start failed:", exc, flush=True)


@app.post("/api/instance/activate")
async def instance_activate():
    win = state["main"]
    try:
        win.show()
        win.restore()
    except Exception:  # noqa: BLE001
        pass
    hwnd = _win_hwnd("main")
    if hwnd:
        try:
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            user32.SetForegroundWindow(hwnd)
        except Exception:  # noqa: BLE001
            pass
    return {"ok": True}


def _quit_app_soon() -> None:
    def _bye() -> None:
        try:
            if _tray_icon is not None:
                _tray_icon.stop()
        except Exception:  # noqa: BLE001
            pass
        for key in ("lyric", "main"):
            try:
                w = state.get(key)
                if w is not None:
                    w.hide()
            except Exception:  # noqa: BLE001
                pass
        time.sleep(0.12)
        try:
            cur = json.loads(INSTANCE_FILE.read_text(encoding="utf-8"))
            if int(cur.get("pid") or 0) == os.getpid():
                INSTANCE_FILE.unlink(missing_ok=True)
        except Exception:  # noqa: BLE001
            pass
        os._exit(0)

    threading.Thread(target=_bye, daemon=True).start()


@app.post("/api/instance/quit")
async def instance_quit():
    _quit_app_soon()
    return {"ok": True}


@app.post("/api/instance/toggle-lyric")
async def instance_toggle_lyric():
    cfg = vault_store.get_desktop_lyric_config()
    updated = vault_store.update_desktop_lyric_config({"visible": not cfg.get("visible")})
    _apply_lyric_config(updated)
    await broadcast("lyricConfig", updated)
    return updated


@app.post("/api/instance/toggle-lyric-lock")
async def instance_toggle_lyric_lock():
    cfg = vault_store.get_desktop_lyric_config()
    updated = vault_store.update_desktop_lyric_config({"locked": not cfg.get("locked")})
    _apply_lyric_config(updated)
    await broadcast("lyricConfig", updated)
    return updated


@app.post("/api/instance/unlock-lyric")
async def instance_unlock_lyric():
    updated = vault_store.update_desktop_lyric_config({"locked": False})
    _apply_lyric_config(updated)
    await broadcast("lyricConfig", updated)
    return updated


@app.post("/api/instance/reset-lyric")
async def instance_reset_lyric():
    sw, sh = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    lw = _lyric_width()
    x = max(0, (sw - lw) // 2)
    y = max(0, sh - LYRIC_H - LYRIC_BOTTOM_GAP)
    hwnd = _win_hwnd("lyric")
    if hwnd:
        user32.SetWindowPos(hwnd, HWND_TOPMOST, x, y, lw, LYRIC_H, SWP_NOACTIVATE)
    return {"ok": True, "x": x, "y": y}


@app.get("/api/lyric/lock-proximity")
def lyric_lock_proximity(x: float = 0, y: float = 0, w: float = 0, h: float = 0):
    """Return whether the cursor is hovering the locked lyric (text area, 36px band above, or unlock button)."""
    cfg = vault_store.get_desktop_lyric_config()
    if not (cfg.get("visible") and cfg.get("locked")):
        state["lock_hover_ts"] = 0.0
        return {"hover": False}
    hwnd = _win_hwnd("lyric")
    if not hwnd:
        return {"hover": False}
    pt, rc = _Pt(), _Rect()
    user32.GetCursorPos(ctypes.byref(pt))
    user32.GetWindowRect(hwnd, ctypes.byref(rc))
    left, top = rc.left + x, rc.top + y
    right, bottom = left + w, top + h
    hover_now = left - 12 <= pt.x <= right + 12 and top - 36 <= pt.y <= bottom + 10
    if not hover_now:
        cx = (rc.left + rc.right) // 2
        half = LOCK_BUTTON_SIZE // 2
        hover_now = (
            cx - half - 2 <= pt.x <= cx + half + 2
            and rc.top + LOCK_BUTTON_TOP - 2 <= pt.y <= rc.top + LOCK_BUTTON_TOP + LOCK_BUTTON_SIZE + 2
        )
    now = time.monotonic()
    if hover_now:
        state["lock_hover_ts"] = now
        return {"hover": True}
    ts = float(state.get("lock_hover_ts") or 0.0)
    return {"hover": bool(ts and now - ts < 0.3)}


@app.get("/api/lyric/cover-color")
def lyric_cover_color(url: str = ""):
    """Extract a calibrated highlight color (lyrics) and warm-balanced ambient color (main UI)."""
    color, ambient = _cover_palette(url)
    return {"color": color, "ambient": ambient}


PLAYBACK_SESSION_FILE = DATA_DIR / "playback_session.json"
LYRIC_POS_FILE = DATA_DIR / "lyric_position.json"


def _load_lyric_position(default_x: int, default_y: int, width: int, height: int) -> tuple[int, int]:
    try:
        if LYRIC_POS_FILE.exists():
            data = json.loads(LYRIC_POS_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict) and "x" in data and "y" in data:
                vx = user32.GetSystemMetrics(76)
                vy = user32.GetSystemMetrics(77)
                vw = user32.GetSystemMetrics(78) or user32.GetSystemMetrics(0)
                vh = user32.GetSystemMetrics(79) or user32.GetSystemMetrics(1)
                x = int(data["x"])
                y = int(data["y"])
                min_x = vx - width + 80
                max_x = vx + vw - 80
                min_y = vy
                max_y = vy + vh - 40
                return max(min_x, min(max_x, x)), max(min_y, min(max_y, y))
    except Exception:
        pass
    return default_x, default_y


def _save_lyric_position(x: int | None = None, y: int | None = None) -> None:
    try:
        if x is None or y is None:
            hwnd = _win_hwnd("lyric")
            if not hwnd:
                return
            rc = ctypes.wintypes.RECT()
            if not user32.GetWindowRect(hwnd, ctypes.byref(rc)):
                return
            x, y = int(rc.left), int(rc.top)
        if x < -10000 or y < -10000:
            return
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        tmp = LYRIC_POS_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps({"x": int(x), "y": int(y)}), encoding="utf-8")
        tmp.replace(LYRIC_POS_FILE)
    except Exception:
        pass


@app.get("/api/playback/session")
def get_playback_session():
    try:
        if PLAYBACK_SESSION_FILE.exists():
            data = json.loads(PLAYBACK_SESSION_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return JSONResponse(data)
    except Exception:
        pass
    return JSONResponse({})


@app.post("/api/playback/session")
async def save_playback_session(request: Request):
    try:
        raw = await request.body()
        if not raw:
            return JSONResponse({"ok": False})
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            return JSONResponse({"ok": False})
        track = data.get("track")
        queue = data.get("queue")
        if not isinstance(queue, list):
            queue = []
        # Cap persisted queue to 200 tracks centered around the active track for instant startup
        if len(queue) > 200:
            cur_uid = track.get("uid") if isinstance(track, dict) else None
            idx = next((i for i, t in enumerate(queue) if isinstance(t, dict) and t.get("uid") == cur_uid), 0)
            start = max(0, idx - 60)
            queue = queue[start : start + 200]
        vol = data.get("volume")
        try:
            vol_val = max(0.0, min(1.0, float(vol))) if vol is not None else 0.35
        except (TypeError, ValueError):
            vol_val = 0.35
        payload = {
            "track": track if isinstance(track, dict) else None,
            "queue": queue,
            "playMode": data.get("playMode") if data.get("playMode") in ("loop", "single", "shuffle") else "loop",
            "currentTimeMs": max(0, int(data.get("currentTimeMs") or 0)),
            "durationMs": max(0, int(data.get("durationMs") or 0)),
            "volume": round(vol_val, 3),
        }
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        tmp = PLAYBACK_SESSION_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        tmp.replace(PLAYBACK_SESSION_FILE)
        return JSONResponse({"ok": True})
    except Exception:
        return JSONResponse({"ok": False})


MOONLIGHT_FALLBACK_AMBIENT = "#CFD4DC"


def _cover_palette(url: str) -> tuple[str, str]:
    cache = state.setdefault("cover_palettes", {})
    if url in cache:
        return cache[url]
    color = "#FFFFFF"
    ambient = MOONLIGHT_FALLBACK_AMBIENT
    try:
        if not url.lower().startswith(("http://", "https://")):
            raise ValueError("unsupported cover url")
        req = urllib.request.Request(
            url, headers={"User-Agent": CHROME_UA, "Accept": "image/*,*/*;q=0.8"})
        data = urllib.request.urlopen(req, timeout=6).read(6_000_000)
        import io
        import colorsys
        from PIL import Image
        image = Image.open(io.BytesIO(data)).convert("RGB")
        image.thumbnail((48, 48))
        try:
            pixels = list(image.get_flattened_data())
        except AttributeError:
            pixels = list(image.getdata())
        total_pixels = max(1, len(pixels))
        white_pixels = 0
        chromatic_pixels = 0
        buckets: dict[int, float] = {}
        for r, g, b in pixels:
            hue, sat, val = colorsys.rgb_to_hsv(r / 255.0, g / 255.0, b / 255.0)
            if val >= 0.85 and sat <= 0.16:
                white_pixels += 1
            if sat < 0.18 or val < 0.12 or val > 0.96:
                continue
            chromatic_pixels += 1
            weight = sat * (0.35 + val)
            idx = int(hue * 36) % 36
            buckets[idx] = buckets.get(idx, 0.0) + weight
        # Predominantly white or monochrome/B&W covers: emit pure clean moonlight white (#CFD4DC), zero brown/red cast
        if (white_pixels / total_pixels) < 0.55 and buckets and (chromatic_pixels / total_pixels) >= 0.05:
            idx = max(buckets, key=buckets.get)
            ar = ag = ab = 0.0
            count = 0.0
            for r, g, b in pixels:
                hue, sat, val = colorsys.rgb_to_hsv(r / 255.0, g / 255.0, b / 255.0)
                if sat < 0.18 or val < 0.12 or val > 0.96:
                    continue
                if int(hue * 36) % 36 == idx:
                    ar += r
                    ag += g
                    ab += b
                    count += 1
            if count:
                hue, sat, _ = colorsys.rgb_to_hsv(
                    ar / count / 255.0, ag / count / 255.0, ab / count / 255.0)
                out_sat = min(0.42, max(0.18, sat * 0.55))
                r, g, b = colorsys.hsv_to_rgb(hue, out_sat, 0.97)
                color = "#%02X%02X%02X" % (round(r * 255), round(g * 255), round(b * 255))

                # Calibrated rich velvety ambient color (no pale icy white glare)
                amb_sat = min(0.56, max(0.28, sat * 0.68))
                amb_val = 0.52 if (0.45 <= hue <= 0.68) else 0.58
                ar2, ag2, ab2 = colorsys.hsv_to_rgb(hue, amb_sat, amb_val)
                ambient = "#%02X%02X%02X" % (round(ar2 * 255), round(ag2 * 255), round(ab2 * 255))
    except Exception as exc:  # noqa: BLE001
        print("[lyric] cover color failed:", exc, flush=True)
    if len(cache) < 200:
        cache[url] = (color, ambient)
    return color, ambient


def _cover_color(url: str) -> str:
    return _cover_palette(url)[0]


HOTKEY_LOCK_ID = 0x4E4C


def _hotkey_loop() -> None:
    """Global Ctrl+Alt+L: toggle desktop lyric lock/unlock."""
    def _toggle() -> None:
        try:
            req = urllib.request.Request(
                "http://127.0.0.1:%d/api/instance/toggle-lyric-lock" % state["port"],
                data=b"{}", method="POST")
            urllib.request.urlopen(req, timeout=2).read()
        except Exception as exc:  # noqa: BLE001
            print("[hotkey] toggle failed:", exc, flush=True)

    if user32.RegisterHotKey(None, HOTKEY_LOCK_ID, 0x0001 | 0x0002 | 0x4000, 0x4C):
        print("[hotkey] Ctrl+Alt+L registered", flush=True)
        msg = wintypes.MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            if msg.message == 0x0312 and int(msg.wParam) == HOTKEY_LOCK_ID:
                _toggle()
        return

    # Ctrl+Alt+L is already taken by another program: detect it globally via polling
    # so the shortcut still works while minimized or in a game.
    print("[hotkey] Ctrl+Alt+L busy; using global polling fallback", flush=True)
    VK_CONTROL, VK_MENU, VK_L = 0x11, 0x12, 0x4C
    was_down = False
    while True:
        down = bool(
            (user32.GetAsyncKeyState(VK_CONTROL) & 0x8000)
            and (user32.GetAsyncKeyState(VK_MENU) & 0x8000)
            and (user32.GetAsyncKeyState(VK_L) & 0x8000)
        )
        if down and not was_down:
            _toggle()
        was_down = down
        time.sleep(0.02)


def main() -> None:
    primary = _claim_single_instance()
    if not primary and _focus_existing_instance():
        print("Nocturne is already running; focused the existing window.", flush=True)
        return
    if not primary:
        # 上一个实例可能刚好正在退出，这里再抢一次互斥量
        primary = _claim_single_instance()
    port = _free_port()
    state["port"] = port
    try:
        INSTANCE_FILE.write_text(json.dumps({"pid": os.getpid(), "port": port}), encoding="utf-8")
    except OSError:
        pass
    dual_engine.set_server_port(port)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    threading.Thread(target=server.run, daemon=True).start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.05)

    sw, sh = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    base = f"http://127.0.0.1:{port}"
    state["main"] = webview.create_window(
        MAIN_TITLE, f"{base}/app/main", width=1280, height=820, min_size=(640, 460),
        frameless=True, easy_drag=False, background_color="#07080B",
    )
    lyric_w = _lyric_width()
    lyric_x, lyric_y = _load_lyric_position(
        max(0, (sw - lyric_w) // 2), max(0, sh - LYRIC_H - LYRIC_BOTTOM_GAP), lyric_w, LYRIC_H
    )
    state["lyric"] = webview.create_window(
        LYRIC_TITLE, f"{base}/app/lyric", width=lyric_w, height=LYRIC_H,
        x=lyric_x, y=lyric_y,
        frameless=True, transparent=True, on_top=True, hidden=True, easy_drag=False,
        background_color="#000000",
    )
    state["lyric"].events.moved += lambda x, y: _save_lyric_position(x, y)

    def _on_main_closing():
        # 关闭按钮 / Alt+F4 / 任务栏关闭 = 先保存字幕位置，再彻底退出并停止播放
        _save_lyric_position()
        _quit_app_soon()
        return True

    state["main"].events.closing += _on_main_closing

    def on_started():
        time.sleep(1.0)
        _set_click_through(_win_hwnd("lyric"), False)
        _apply_lyric_config(vault_store.get_desktop_lyric_config())
        _start_tray()
        threading.Thread(target=_hotkey_loop, name="hotkey", daemon=True).start()

    def _disable_eco_qos() -> None:
        # Opt out of Windows 11 Efficiency Mode (EcoQoS) so fullscreen games never starve audio proxy
        try:
            class _POWER_THROTTLING(ctypes.Structure):
                _fields_ = [("Version", ctypes.c_ulong), ("ControlMask", ctypes.c_ulong), ("StateMask", ctypes.c_ulong)]
            hproc = ctypes.windll.kernel32.GetCurrentProcess()
            pt = _POWER_THROTTLING(1, 1, 0)  # PROCESS_POWER_THROTTLING_EXECUTION_SPEED = 1, State = 0 (off)
            ctypes.windll.kernel32.SetProcessInformation(hproc, 4, ctypes.byref(pt), ctypes.sizeof(pt))
            ctypes.windll.kernel32.SetPriorityClass(hproc, 0x00008000)  # ABOVE_NORMAL_PRIORITY_CLASS
        except Exception:  # noqa: BLE001
            pass

    _disable_eco_qos()
    threading.Thread(target=_lyric_poller, daemon=True).start()
    existing_args = os.environ.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "").strip()
    bg_flags = (
        "--disable-background-timer-throttling "
        "--disable-renderer-backgrounding "
        "--disable-backgrounding-occluded-windows "
        "--autoplay-policy=no-user-gesture-required "
        "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling"
    )
    if "--disable-backgrounding-occluded-windows" not in existing_args:
        os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = (
            f"{existing_args} {bg_flags}".strip() if existing_args else bg_flags
        )
    storage = WEBVIEW_DIR if primary else DATA_DIR / ("webview-%s-%d" % (INSTALL_TAG, os.getpid()))
    try:
        webview.start(on_started, gui="edgechromium", storage_path=str(storage), debug="--debug" in sys.argv)
    finally:
        try:
            cur = json.loads(INSTANCE_FILE.read_text(encoding="utf-8"))
            if int(cur.get("pid") or 0) == os.getpid():
                INSTANCE_FILE.unlink(missing_ok=True)
        except Exception:  # noqa: BLE001
            pass


if __name__ == "__main__":
    main()
