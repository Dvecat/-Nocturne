"""Persistent JSON vault store (~/.nocturne/vault.json) for Nocturne."""

from __future__ import annotations

import copy
import json
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any

VAULT_DIR = Path.home() / ".nocturne"
VAULT_PATH = VAULT_DIR / "vault.json"

VALID_PLATFORMS = ("netease", "qqmusic")
VALID_LYRIC_THEMES = ("moonlight", "champagne", "mist")

def _build_default_vault() -> dict[str, Any]:
    return {
        "mixed_playlists": [],
        "hybrid_extras": {},
        "manual_overrides": {},
        "liked_tracks": [],
        "hidden_favorites": [],
        "cookies": {
            "netease": "",
            "qqmusic": "",
        },
        "desktop_lyric": {
            "visible": False,
            "locked": False,
            "fontSize": 26,
            "dualLine": True,
            "theme": "moonlight",
        },
    }


def sanitize_track(track: dict[str, Any]) -> dict[str, Any]:
    """Normalize a UnifiedTrack dictionary before persisting."""
    platform = str(track.get("platform", "netease")).strip()
    if platform not in VALID_PLATFORMS:
        platform = "netease"
    track_id = str(track.get("id", "")).strip()
    uid = str(track.get("uid") or f"{platform}:{track_id}").strip()
    artists_raw = track.get("artists")
    if isinstance(artists_raw, list):
        artists = [str(a).strip() for a in artists_raw if str(a).strip()]
    elif isinstance(artists_raw, str) and artists_raw.strip():
        artists = [artists_raw.strip()]
    else:
        artists = ["未知艺术家"]

    cleaned: dict[str, Any] = {
        "uid": uid,
        "platform": platform,
        "id": track_id,
        "title": str(track.get("title", "未知曲目")).strip() or "未知曲目",
        "artists": artists,
        "album": str(track.get("album", "")).strip(),
        "coverUrl": str(track.get("coverUrl", "")).strip(),
        "durationMs": max(0, int(track.get("durationMs") or 0)),
        "playable": bool(track.get("playable", True)),
    }
    if track.get("extraId"):
        cleaned["extraId"] = str(track["extraId"]).strip()
    if track.get("previewOnly"):
        cleaned["previewOnly"] = True
    if track.get("qualityTag"):
        cleaned["qualityTag"] = str(track["qualityTag"]).strip()
    if isinstance(track.get("matchedAlt"), dict):
        cleaned["matchedAlt"] = copy.deepcopy(track["matchedAlt"])
    return cleaned


def _read_library(raw: bytes) -> dict[str, Any]:
    data = json.loads(raw.decode("utf-8-sig"))
    if not isinstance(data, dict) or not data:
        raise ValueError("Invalid vault root")
    for key, default in _build_default_vault().items():
        if key in data and not isinstance(data[key], type(default)):
            raise ValueError(f"Invalid vault field: {key}")
    if not all(isinstance(uid, str) for uid in data.get("hidden_favorites", [])):
        raise ValueError("Invalid hidden favorites")
    return data


class VaultStore:
    """Thread-safe persistent JSON store backed by ~/.nocturne/vault.json."""

    def __init__(self, path: Path = VAULT_PATH) -> None:
        self._path = path
        self._lock = threading.RLock()
        self._data: dict[str, Any] = {}
        self._previous_library: str | None = None
        self._load_or_init()

    @property
    def path(self) -> Path:
        return self._path

    def _load_or_init(self) -> None:
        with self._lock:
            defaults = _build_default_vault()
            backup = self._path.with_suffix(".json.bak")
            try:
                raw = self._path.read_bytes()
            except FileNotFoundError:
                if not backup.is_file():
                    self._data = defaults
                    self._save_locked()
                    return
                # The main vault may be missing after an interrupted replace.
                # Only restore a backup that fully validates; otherwise keep it
                # untouched instead of overwriting it with empty defaults.
                loaded = _read_library(backup.read_bytes())
                changed = True
            else:
                changed = False
                try:
                    loaded = _read_library(raw)
                except ValueError as exc:
                    if not backup.is_file():
                        raise ValueError(f"数据文件损坏，已保留原文件：{self._path}") from exc
                    loaded = _read_library(backup.read_bytes())
                    damaged = self._path.with_suffix(f".corrupt.{uuid.uuid4().hex}")
                    damaged.write_bytes(raw)
                    changed = True
                    print(f"已从备份恢复，损坏文件保存在 {damaged}")

            self._data = loaded
            self._previous_library = self._library_snapshot()
            if not isinstance(loaded.get("mixed_playlists"), list):
                loaded["mixed_playlists"] = defaults["mixed_playlists"]
                changed = True

            if not isinstance(loaded.get("hybrid_extras"), dict):
                loaded["hybrid_extras"] = {}
                changed = True

            if not isinstance(loaded.get("manual_overrides"), dict):
                loaded["manual_overrides"] = {}
                changed = True

            if not isinstance(loaded.get("liked_tracks"), list):
                loaded["liked_tracks"] = []
                changed = True

            cookies = loaded.get("cookies")
            if not isinstance(cookies, dict):
                loaded["cookies"] = copy.deepcopy(defaults["cookies"])
                changed = True
            else:
                for p in VALID_PLATFORMS:
                    if not isinstance(cookies.get(p), str):
                        cookies[p] = ""
                        changed = True

            dlyric = loaded.get("desktop_lyric")
            if not isinstance(dlyric, dict):
                loaded["desktop_lyric"] = copy.deepcopy(defaults["desktop_lyric"])
                changed = True
            else:
                for k, v in defaults["desktop_lyric"].items():
                    if k not in dlyric:
                        dlyric[k] = v
                        changed = True
                if dlyric.get("theme") not in VALID_LYRIC_THEMES:
                    dlyric["theme"] = "moonlight"
                    changed = True

            if changed:
                self._save_locked()

    def _save_locked(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = self._path.with_suffix(f".tmp.{os.getpid()}.{threading.get_ident()}")
        payload = json.dumps(self._data, ensure_ascii=False, indent=2)
        # Keep the previous committed music library without retaining login cookies.
        if self._previous_library is not None:
            tmp_path.write_text(self._previous_library, encoding="utf-8")
            os.replace(tmp_path, self._path.with_suffix(".json.bak"))
        tmp_path.write_text(payload, encoding="utf-8")
        os.replace(tmp_path, self._path)
        self._previous_library = self._library_snapshot()

    def _library_snapshot(self) -> str:
        return json.dumps({k: v for k, v in self._data.items() if k != "cookies"}, ensure_ascii=False)

    # ------------------------------------------------------------------
    # Cookies
    # ------------------------------------------------------------------
    def get_cookies(self) -> dict[str, str]:
        with self._lock:
            cookies = self._data.get("cookies", {})
            return {
                "netease": str(cookies.get("netease", "")),
                "qqmusic": str(cookies.get("qqmusic", "")),
            }

    def get_cookie(self, platform: str) -> str:
        with self._lock:
            return str(self._data.get("cookies", {}).get(platform, ""))

    def set_cookie(self, platform: str, cookie_str: str) -> None:
        if platform not in VALID_PLATFORMS:
            return
        with self._lock:
            self._data.setdefault("cookies", {})[platform] = cookie_str.strip()
            self._save_locked()

    def clear_cookie(self, platform: str) -> None:
        self.set_cookie(platform, "")

    # ------------------------------------------------------------------
    # Manual Source Overrides
    # ------------------------------------------------------------------
    def get_manual_override(self, track_uid: str) -> dict[str, Any] | None:
        with self._lock:
            item = self._data.get("manual_overrides", {}).get(track_uid)
            return copy.deepcopy(item) if isinstance(item, dict) else None

    def get_all_manual_overrides(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            return copy.deepcopy(self._data.get("manual_overrides", {}))

    def set_manual_override(
        self, track_uid: str, target_track: dict[str, Any] | None
    ) -> None:
        uid = (track_uid or "").strip()
        if not uid:
            return
        with self._lock:
            overrides = self._data.setdefault("manual_overrides", {})
            if target_track is None:
                if uid in overrides:
                    del overrides[uid]
                    self._save_locked()
            else:
                overrides[uid] = sanitize_track(target_track)
                self._save_locked()

    # ------------------------------------------------------------------
    # Liked Tracks
    # ------------------------------------------------------------------
    def get_liked_tracks(self) -> list[dict[str, Any]]:
        with self._lock:
            tracks = copy.deepcopy(self._data.get("liked_tracks", []))
            for t in tracks:
                t["liked"] = True
            return tracks

    def get_liked_uids(self) -> list[str]:
        with self._lock:
            return [
                str(t.get("uid"))
                for t in self._data.get("liked_tracks", [])
                if isinstance(t, dict) and t.get("uid")
            ]

    def get_liked_uid_set(self) -> set[str]:
        return set(self.get_liked_uids())

    def hidden_favorites(self) -> set[str]:
        with self._lock:
            return set(self._data.get("hidden_favorites", []))

    def set_liked(self, track: dict[str, Any], liked: bool, *, hide_remote: bool = False) -> list[str]:
        cleaned = sanitize_track(track)
        uid = cleaned["uid"]
        with self._lock:
            items: list[dict[str, Any]] = self._data.setdefault("liked_tracks", [])
            items = [t for t in items if isinstance(t, dict) and t.get("uid") != uid]
            if liked:
                cleaned["liked"] = True
                items.insert(0, cleaned)
            self._data["liked_tracks"] = items
            hidden = self.hidden_favorites()
            if not liked and hide_remote:
                hidden.add(uid)
            else:
                hidden.discard(uid)
            self._data["hidden_favorites"] = sorted(hidden)
            self._save_locked()
            return [str(t["uid"]) for t in items if t.get("uid")]

    def annotate_liked(self, tracks: list[dict[str, Any]]) -> list[dict[str, Any]]:
        liked_set = self.get_liked_uid_set()
        for t in tracks:
            if t.get("uid") in liked_set:
                t["liked"] = True
            elif "liked" in t and not t["liked"]:
                t["liked"] = False
        return tracks

    # ------------------------------------------------------------------
    # Mixed Playlists
    # ------------------------------------------------------------------
    def _playlist_summary(self, raw_pl: dict[str, Any]) -> dict[str, Any]:
        tracks = raw_pl.get("tracks")
        track_list = tracks if isinstance(tracks, list) else []
        cover = str(raw_pl.get("coverUrl") or "").strip()
        if not cover and track_list:
            cover = str(track_list[0].get("coverUrl") or "").strip()
        summary: dict[str, Any] = {
            "id": str(raw_pl.get("id")),
            "kind": "mixed",
            "name": str(raw_pl.get("name") or "未命名私藏歌单"),
            "trackCount": len(track_list),
            "editable": True,
        }
        desc = raw_pl.get("description")
        if isinstance(desc, str) and desc.strip():
            summary["description"] = desc.strip()
        if cover:
            summary["coverUrl"] = cover
        return summary

    def get_mixed_playlists(self) -> list[dict[str, Any]]:
        with self._lock:
            return [
                self._playlist_summary(pl)
                for pl in self._data.get("mixed_playlists", [])
                if isinstance(pl, dict) and pl.get("id")
            ]

    def get_mixed_playlist_detail(
        self, playlist_id: str
    ) -> tuple[dict[str, Any], list[dict[str, Any]]] | None:
        with self._lock:
            for pl in self._data.get("mixed_playlists", []):
                if isinstance(pl, dict) and str(pl.get("id")) == playlist_id:
                    summary = self._playlist_summary(pl)
                    tracks = copy.deepcopy(
                        pl.get("tracks") if isinstance(pl.get("tracks"), list) else []
                    )
                    self.annotate_liked(tracks)
                    return summary, tracks
            return None

    def create_mixed_playlist(
        self, name: str, description: str | None = None
    ) -> dict[str, Any]:
        clean_name = (name or "").strip() or "午夜自建混音辑"
        clean_desc = (description or "").strip() or "跨平台混合歌单 · 本地私藏"
        pl_id = f"mixed:{uuid.uuid4().hex[:10]}"
        new_pl: dict[str, Any] = {
            "id": pl_id,
            "kind": "mixed",
            "name": clean_name,
            "description": clean_desc,
            "coverUrl": "",
            "editable": True,
            "createdAt": int(time.time() * 1000),
            "tracks": [],
        }
        with self._lock:
            self._data.setdefault("mixed_playlists", []).insert(0, new_pl)
            self._save_locked()
            return self._playlist_summary(new_pl)

    def rename_mixed_playlist(self, playlist_id: str, new_name: str) -> bool:
        clean_name = (new_name or "").strip()
        if not clean_name:
            return False
        with self._lock:
            for pl in self._data.get("mixed_playlists", []):
                if isinstance(pl, dict) and str(pl.get("id")) == playlist_id:
                    pl["name"] = clean_name
                    self._save_locked()
                    return True
            return False

    def delete_mixed_playlist(self, playlist_id: str) -> bool:
        with self._lock:
            before = len(self._data.get("mixed_playlists", []))
            self._data["mixed_playlists"] = [
                pl
                for pl in self._data.get("mixed_playlists", [])
                if not (isinstance(pl, dict) and str(pl.get("id")) == playlist_id)
            ]
            if len(self._data["mixed_playlists"]) != before:
                self._save_locked()
                return True
            return False

    def add_track_to_mixed(self, playlist_id: str, track: dict[str, Any]) -> bool:
        cleaned = sanitize_track(track)
        with self._lock:
            for pl in self._data.get("mixed_playlists", []):
                if isinstance(pl, dict) and str(pl.get("id")) == playlist_id:
                    tracks: list[dict[str, Any]] = pl.setdefault("tracks", [])
                    if any(t.get("uid") == cleaned["uid"] for t in tracks):
                        return True
                    tracks.insert(0, cleaned)
                    if cleaned.get("coverUrl") and not pl.get("coverUrl"):
                        pl["coverUrl"] = cleaned["coverUrl"]
                    self._save_locked()
                    return True
            return False

    def remove_track_from_mixed(self, playlist_id: str, track_uid: str) -> bool:
        with self._lock:
            for pl in self._data.get("mixed_playlists", []):
                if isinstance(pl, dict) and str(pl.get("id")) == playlist_id:
                    tracks: list[dict[str, Any]] = pl.get("tracks", [])
                    new_tracks = [t for t in tracks if t.get("uid") != track_uid]
                    if len(new_tracks) != len(tracks):
                        pl["tracks"] = new_tracks
                        old_cover = str(pl.get("coverUrl") or "").strip()
                        if not new_tracks:
                            pl["coverUrl"] = ""
                        else:
                            removed_covers = {
                                str(t.get("coverUrl") or "").strip()
                                for t in tracks
                                if t.get("uid") == track_uid
                                and str(t.get("coverUrl") or "").strip()
                            }
                            if old_cover and old_cover not in removed_covers:
                                # Custom cover, or one still used by a retained track.
                                pass
                            elif old_cover and any(
                                str(t.get("coverUrl") or "").strip() == old_cover
                                for t in new_tracks
                            ):
                                pass
                            else:
                                pl["coverUrl"] = next(
                                    (
                                        str(t.get("coverUrl") or "").strip()
                                        for t in new_tracks
                                        if str(t.get("coverUrl") or "").strip()
                                    ),
                                    "",
                                )
                        self._save_locked()
                        return True
                    return False
            return False

    # ------------------------------------------------------------------
    # Hybrid Cross-Platform Extras on Native Remote Playlists
    # ------------------------------------------------------------------
    def get_hybrid_extras(self, playlist_id: str) -> list[dict[str, Any]]:
        with self._lock:
            items = self._data.get("hybrid_extras", {}).get(playlist_id, [])
            cloned = copy.deepcopy(items) if isinstance(items, list) else []
            return self.annotate_liked(cloned)

    def add_hybrid_extra(self, playlist_id: str, track: dict[str, Any]) -> bool:
        cleaned = sanitize_track(track)
        with self._lock:
            extras_map: dict[str, list[dict[str, Any]]] = self._data.setdefault(
                "hybrid_extras", {}
            )
            items = extras_map.setdefault(playlist_id, [])
            if any(t.get("uid") == cleaned["uid"] for t in items):
                return False
            items.insert(0, cleaned)
            self._save_locked()
            return True

    def remove_hybrid_extra(self, playlist_id: str, track_uid: str) -> bool:
        with self._lock:
            extras_map: dict[str, list[dict[str, Any]]] = self._data.get(
                "hybrid_extras", {}
            )
            items = extras_map.get(playlist_id)
            if not isinstance(items, list):
                return False
            filtered = [t for t in items if t.get("uid") != track_uid]
            if len(filtered) != len(items):
                if filtered:
                    extras_map[playlist_id] = filtered
                else:
                    extras_map.pop(playlist_id, None)
                self._save_locked()
                return True
            return False

    def reconcile_hybrid_extras(
        self, playlist_id: str, remote_uids: list[str]
    ) -> int:
        """Drop legacy hybrid duplicates now confirmed present in the remote list.

        Only UIDs explicitly reported by a successful remote detail fetch are
        removed; distinct local-only entries are preserved.
        """
        remote = {str(uid) for uid in remote_uids if str(uid)}
        if not remote:
            return 0
        with self._lock:
            extras_map: dict[str, list[dict[str, Any]]] = self._data.get(
                "hybrid_extras", {}
            )
            items = extras_map.get(playlist_id)
            if not isinstance(items, list):
                return 0
            filtered = [
                t
                for t in items
                if not isinstance(t, dict) or str(t.get("uid") or "") not in remote
            ]
            removed = len(items) - len(filtered)
            if removed:
                if filtered:
                    extras_map[playlist_id] = filtered
                else:
                    extras_map.pop(playlist_id, None)
                self._save_locked()
            return removed

    # ------------------------------------------------------------------
    # Desktop Lyric Floating Window Config
    # ------------------------------------------------------------------
    def get_desktop_lyric_config(self) -> dict[str, Any]:
        with self._lock:
            cfg = self._data.get("desktop_lyric", {})
            theme = str(cfg.get("theme", "moonlight"))
            if theme not in VALID_LYRIC_THEMES:
                theme = "moonlight"
            return {
                "visible": bool(cfg.get("visible", False)),
                "locked": bool(cfg.get("locked", False)),
                "fontSize": max(16, min(56, int(cfg.get("fontSize", 26)))),
                "dualLine": bool(cfg.get("dualLine", True)),
                "theme": theme,
            }

    def update_desktop_lyric_config(self, patch: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            cfg = self._data.setdefault("desktop_lyric", {})
            if "visible" in patch and patch["visible"] is not None:
                cfg["visible"] = bool(patch["visible"])
            if "locked" in patch and patch["locked"] is not None:
                cfg["locked"] = bool(patch["locked"])
            if "fontSize" in patch and patch["fontSize"] is not None:
                try:
                    cfg["fontSize"] = max(16, min(56, int(patch["fontSize"])))
                except (TypeError, ValueError):
                    pass
            if "dualLine" in patch and patch["dualLine"] is not None:
                cfg["dualLine"] = bool(patch["dualLine"])
            if "theme" in patch and patch["theme"] in VALID_LYRIC_THEMES:
                cfg["theme"] = patch["theme"]
            self._save_locked()
            return self.get_desktop_lyric_config()


vault_store = VaultStore()
