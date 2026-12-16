"""Dual-source aggregation engine (NetEase Cloud Music + QQ Music) for Nocturne.

Strictly uses official public Web APIs and the user's own login cookies obtained
via official QR/web login windows. Never bypasses paywalls or DRM.
"""

from __future__ import annotations

import asyncio
import base64
import copy
import html
import json
import random
import re
import urllib.parse
from typing import Any

import httpx

from .store import VaultStore, sanitize_track, vault_store

CHROME_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"
)

NOISE_KEYWORDS = (
    "live",
    "现场",
    "翻唱",
    "cover",
    "伴奏",
    "inst",
    "instrumental",
    "karaoke",
    "卡拉ok",
    "dj",
    "remix",
    "混音",
    "串烧",
    "铃声",
    "纯音乐版",
    "消音",
)

# ======================================================================
# Helper Functions: Cookies, URLs, Normalization, Lyrics Parsing
# ======================================================================


def parse_cookie_map(raw_cookie: str) -> dict[str, str]:
    result: dict[str, str] = {}
    if not raw_cookie:
        return result
    for part in raw_cookie.split(";"):
        piece = part.strip()
        if not piece or "=" not in piece:
            continue
        k, v = piece.split("=", 1)
        k = k.strip()
        v = v.strip()
        if k:
            result[k] = v
    return result


def build_netease_cookie(raw_cookie: str) -> str:
    trimmed = (raw_cookie or "").strip().rstrip(";").strip()
    cmap = parse_cookie_map(trimmed)
    extras: list[str] = []
    if "os" not in {k.lower() for k in cmap}:
        extras.append("os=pc")
    if "appver" not in {k.lower() for k in cmap}:
        extras.append("appver=2.10.13")
    if not trimmed:
        return "; ".join(extras)
    return f"{trimmed}; {'; '.join(extras)}" if extras else trimmed


def extract_netease_csrf(raw_cookie: str) -> str:
    return parse_cookie_map(raw_cookie).get("__csrf", "")


def append_netease_csrf(url: str, raw_cookie: str) -> str:
    csrf = extract_netease_csrf(raw_cookie)
    if not csrf:
        return url
    sep = "&" if "?" in url else "?"
    return f"{url}{sep}csrf_token={urllib.parse.quote(csrf)}"


def extract_qq_uin(raw_cookie: str) -> str:
    cmap = parse_cookie_map(raw_cookie)
    for key in ("uin", "euin", "wxuin", "p_uin", "pt2gguin"):
        val = cmap.get(key, "").strip()
        if not val:
            continue
        val = urllib.parse.unquote(val)
        cleaned = re.sub(r"^[oO0]+", "", val)
        if cleaned.isdigit():
            return cleaned
        digits = re.sub(r"\D+", "", val)
        digits = digits.lstrip("0")
        if digits:
            return digits
    return ""


def extract_qq_auth_key(raw_cookie: str) -> str:
    cmap = parse_cookie_map(raw_cookie)
    for key in ("qm_keyst", "qqmusic_key", "p_skey", "skey", "wx_access_token"):
        val = cmap.get(key, "").strip()
        if val:
            return val
    return ""


def compute_qq_gtk(raw_cookie: str) -> int:
    key = extract_qq_auth_key(raw_cookie)
    h = 5381
    for ch in key:
        h += (h << 5) + ord(ch)
    return h & 0x7FFFFFFF


def normalize_https_url(url: str | None, size_param: str | None = None) -> str:
    if not url:
        return ""
    clean = url.strip()
    if clean.startswith("//"):
        clean = "https:" + clean
    elif clean.lower().startswith("http://"):
        clean = "https://" + clean[7:]
    if size_param and "music.126.net" in clean and "param=" not in clean:
        sep = "&" if "?" in clean else "?"
        clean = f"{clean}{sep}param={size_param}"
    return clean


def strip_jsonp(raw_text: str) -> dict[str, Any] | None:
    text = (raw_text or "").strip()
    if not text:
        return None
    if text.startswith("{"):
        try:
            return json.loads(text)
        except Exception:
            return None
    m = re.search(r"^[a-zA-Z0-9_$]+\(([\s\S]*)\)\s*;?\s*$", text)
    if m:
        try:
            return json.loads(m.group(1))
        except Exception:
            return None
    return None


def _normalize_compare_text(s: str) -> str:
    text = (s or "").lower().strip()
    # Remove bracketed suffixes such as (Remastered 2009), （电影原声）, [Explicit]
    text = re.sub(r"[\(\[（【][^)\]）】]*[\)\]）】]", " ", text)
    text = re.sub(r"[^\w\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+", "", text)
    return text


def _contains_noise_keyword(s: str) -> bool:
    low = (s or "").lower()
    for kw in NOISE_KEYWORDS:
        if kw.isascii():
            if re.search(rf"(?:^|[^a-z0-9]){re.escape(kw)}(?:$|[^a-z0-9])", low):
                return True
        else:
            if kw in low:
                return True
    return False


def score_cross_platform_candidate(
    source: dict[str, Any], candidate: dict[str, Any]
) -> float:
    """Triple-check candidate scoring:
    1. Reject noise versions (live/cover/inst/dj/remix) unless source itself is one.
    2. Title equivalence check.
    3. Artist match + duration delta <= 3500ms check.
    Returns < 0 if rejected, otherwise score >= 60 (higher is better).
    """
    src_title_raw = str(source.get("title") or "")
    cand_title_raw = str(candidate.get("title") or "")
    cand_album_raw = str(candidate.get("album") or "")

    src_has_noise = _contains_noise_keyword(src_title_raw)
    if not src_has_noise:
        if _contains_noise_keyword(cand_title_raw) or _contains_noise_keyword(
            cand_album_raw
        ):
            return -1.0

    src_norm = _normalize_compare_text(src_title_raw)
    cand_norm = _normalize_compare_text(cand_title_raw)
    if not src_norm or not cand_norm:
        return -1.0

    if src_norm == cand_norm:
        title_score = 55.0
    elif (src_norm in cand_norm or cand_norm in src_norm) and (
        min(len(src_norm), len(cand_norm)) / max(len(src_norm), len(cand_norm)) >= 0.68
    ):
        title_score = 42.0
    else:
        return -1.0

    # Duration delta <= 3500ms
    src_dur = int(source.get("durationMs") or 0)
    cand_dur = int(candidate.get("durationMs") or 0)
    dur_score = 10.0
    if src_dur > 0 and cand_dur > 0:
        diff = abs(src_dur - cand_dur)
        if diff > 3500:
            return -1.0
        dur_score = max(5.0, 25.0 - (diff / 200.0))

    # Artist matching
    src_artists = [
        _normalize_compare_text(str(a))
        for a in (source.get("artists") or [])
        if _normalize_compare_text(str(a))
    ]
    cand_artists = [
        _normalize_compare_text(str(a))
        for a in (candidate.get("artists") or [])
        if _normalize_compare_text(str(a))
    ]
    artist_matched = False
    for sa in src_artists:
        for ca in cand_artists:
            if sa == ca or (len(sa) >= 2 and len(ca) >= 2 and (sa in ca or ca in sa)):
                artist_matched = True
                break
        if artist_matched:
            break

    if not artist_matched:
        return -1.0

    artist_score = 25.0
    quality_bonus = 0.0
    qtag = str(candidate.get("qualityTag") or "").upper()
    if "HI-RES" in qtag:
        quality_bonus = 6.0
    elif "SQ" in qtag:
        quality_bonus = 5.0
    elif "HQ" in qtag:
        quality_bonus = 3.0

    if not candidate.get("playable", True):
        return -1.0
    if candidate.get("previewOnly"):
        quality_bonus -= 18.0

    return title_score + dur_score + artist_score + quality_bonus


# ======================================================================
# Full Karaoke Word-by-Word Lyrics Parser (YRC + QRC + LRC + Simulated)
# ======================================================================


def _decode_entities(text: str) -> str:
    if not text:
        return ""
    return html.unescape(text)


def _extract_qrc_xml(raw: str) -> str:
    trimmed = (raw or "").strip()
    if "LyricContent=" not in trimmed:
        return trimmed
    m = re.search(r'LyricContent="([\s\S]*?)"\s*/?>', trimmed) or re.search(
        r"LyricContent='([\s\S]*?)'\s*/?>", trimmed
    )
    return _decode_entities(m.group(1)) if m else trimmed


def _parse_yrc_lines(yrc_raw: str) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    word_re = re.compile(r"\((\d+),(\d+)(?:,\d+)?\)([^(]*)")
    for raw_line in (yrc_raw or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("{") and line.endswith("}"):
            try:
                obj = json.loads(line)
                if isinstance(obj.get("t"), (int, float)) and isinstance(
                    obj.get("c"), list
                ):
                    txt = _decode_entities(
                        "".join(str(seg.get("tx") or "") for seg in obj["c"])
                    ).strip()
                    if txt:
                        result.append(
                            {"timeMs": max(0, int(round(obj["t"]))), "text": txt}
                        )
            except Exception:
                pass
            continue

        hm = re.match(r"^\[(\d+),(\d+)\]([\s\S]*)$", line)
        if not hm:
            continue
        line_start = max(0, int(hm.group(1)))
        line_dur = int(hm.group(2))
        body = hm.group(3)

        words: list[dict[str, Any]] = []
        for wm in word_re.finditer(body):
            w_start = max(0, int(wm.group(1)))
            w_dur = max(0, int(wm.group(2)))
            w_txt = _decode_entities(wm.group(3))
            if w_txt:
                words.append(
                    {"startMs": w_start, "durationMs": w_dur, "text": w_txt}
                )

        combined = (
            "".join(w["text"] for w in words).strip()
            if words
            else _decode_entities(re.sub(r"\(\d+,\d+(?:,\d+)?\)", "", body)).strip()
        )
        if not combined:
            continue
        entry: dict[str, Any] = {
            "timeMs": line_start,
            "text": combined,
        }
        if line_dur > 0:
            entry["durationMs"] = line_dur
        if words:
            entry["words"] = words
        result.append(entry)

    result.sort(key=lambda x: x["timeMs"])
    return result


def _parse_qrc_lines(qrc_raw: str) -> list[dict[str, Any]]:
    content = _extract_qrc_xml(qrc_raw)
    if "[" not in content:
        return []
    result: list[dict[str, Any]] = []
    offset_ms = 0
    qrc_word_re = re.compile(r"([\s\S]*?)\((\d+),(\d+)\)")
    yrc_word_re = re.compile(r"\((\d+),(\d+)(?:,\d+)?\)([^(]*)")

    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        om = re.match(r"^\[offset:([+-]?\d+)\]$", line, re.IGNORECASE)
        if om:
            try:
                offset_ms = int(om.group(1))
            except ValueError:
                offset_ms = 0
            continue
        if re.match(r"^\[[a-zA-Z]+:[^\]]*\]$", line):
            continue
        hm = re.match(r"^\[(\d+),(\d+)\]([\s\S]*)$", line)
        if not hm:
            continue
        line_start = max(0, int(hm.group(1)) - offset_ms)
        line_dur = int(hm.group(2))
        body = hm.group(3)
        words: list[dict[str, Any]] = []

        if body.startswith("(") and re.match(r"^\(\d+,\d+", body):
            for wm in yrc_word_re.finditer(body):
                w_txt = _decode_entities(wm.group(3))
                if w_txt:
                    words.append(
                        {
                            "startMs": max(0, int(wm.group(1)) - offset_ms),
                            "durationMs": max(0, int(wm.group(2))),
                            "text": w_txt,
                        }
                    )
        else:
            for wm in qrc_word_re.finditer(body):
                w_txt = _decode_entities(wm.group(1))
                if w_txt:
                    words.append(
                        {
                            "startMs": max(0, int(wm.group(2)) - offset_ms),
                            "durationMs": max(0, int(wm.group(3))),
                            "text": w_txt,
                        }
                    )

        combined = (
            "".join(w["text"] for w in words).strip()
            if words
            else _decode_entities(re.sub(r"\(\d+,\d+\)", "", body)).strip()
        )
        if not combined:
            continue
        entry: dict[str, Any] = {"timeMs": line_start, "text": combined}
        if line_dur > 0:
            entry["durationMs"] = line_dur
        if words:
            entry["words"] = words
        result.append(entry)

    result.sort(key=lambda x: x["timeMs"])
    return result


def _parse_standard_lrc(lrc_raw: str) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    if not lrc_raw:
        return result
    offset_ms = 0
    tag_re = re.compile(r"\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]")

    for raw_line in lrc_raw.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        om = re.match(r"^\[offset:([+-]?\d+)\]$", line, re.IGNORECASE)
        if om:
            try:
                offset_ms = int(om.group(1))
            except ValueError:
                offset_ms = 0
            continue

        ms_match = re.match(r"^\[(\d+),(\d+)\]([\s\S]*)$", line)
        if ms_match and ":" not in line[:12]:
            t_ms = max(0, int(ms_match.group(1)) - offset_ms)
            d_ms = int(ms_match.group(2))
            txt = _decode_entities(re.sub(r"\(\d+,\d+\)", "", ms_match.group(3))).strip()
            if txt and txt != "//":
                entry: dict[str, Any] = {"timeMs": t_ms, "text": txt}
                if d_ms > 0:
                    entry["durationMs"] = d_ms
                result.append(entry)
            continue

        timestamps: list[int] = []
        last_end = 0
        for m in tag_re.finditer(line):
            minutes = int(m.group(1))
            seconds = int(m.group(2))
            frac = m.group(3) or "0"
            if len(frac) == 1:
                millis = int(frac) * 100
            elif len(frac) == 2:
                millis = int(frac) * 10
            else:
                millis = int(frac[:3])
            total_ms = max(0, minutes * 60_000 + seconds * 1000 + millis - offset_ms)
            timestamps.append(total_ms)
            last_end = m.end()

        if not timestamps:
            continue
        txt = _decode_entities(line[last_end:]).strip()
        if not txt or txt == "//":
            continue
        for t_ms in timestamps:
            result.append({"timeMs": t_ms, "text": txt})

    result.sort(key=lambda x: x["timeMs"])
    return result


_KARAOKE_TOKEN_RE = re.compile(
    r"[A-Za-z0-9']+[.,!?;:'\")]*\s*"
    r"|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af][，。！？、；：,.!?;:'\"”’）)]*\s*"
    r"|\S+\s*"
)


def _build_simulated_words(
    start_ms: int, duration_ms: int, text: str
) -> list[dict[str, Any]]:
    tokens = _KARAOKE_TOKEN_RE.findall(text) or [text]
    weights: list[float] = []
    for tok in tokens:
        t = tok.strip()
        if not t:
            weights.append(0.3)
        elif re.match(r"^[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]", t):
            weights.append(1.1)
        else:
            weights.append(max(0.85, min(2.6, len(t) * 0.42)))

    total_w = sum(weights) or 1.0
    safe_dur = max(300, duration_ms)
    words: list[dict[str, Any]] = []
    cursor = start_ms
    for idx, tok in enumerate(tokens):
        is_last = idx == len(tokens) - 1
        raw_dur = int(round((weights[idx] / total_w) * safe_dur))
        w_dur = (
            max(40, start_ms + safe_dur - cursor) if is_last else max(40, raw_dur)
        )
        words.append({"startMs": cursor, "durationMs": w_dur, "text": tok})
        cursor += w_dur
    return words


def _align_translations(
    lines: list[dict[str, Any]], trans_lines: list[dict[str, Any]]
) -> int:
    if not lines or not trans_lines:
        return 0
    exact_map: dict[int, str] = {}
    for t in trans_lines:
        txt = t.get("text", "")
        if txt and txt != "//":
            exact_map[int(t["timeMs"])] = txt

    used: set[int] = set()
    matched_count = 0
    for line in lines:
        l_time = int(line["timeMs"])
        exact = exact_map.get(l_time)
        if exact and exact != line["text"]:
            line["translation"] = exact
            matched_count += 1
            continue

        best_idx = -1
        best_diff = 750
        for idx, cand in enumerate(trans_lines):
            if idx in used:
                continue
            c_txt = cand.get("text", "")
            if not c_txt or c_txt == "//":
                continue
            diff = abs(int(cand["timeMs"]) - l_time)
            if diff <= best_diff:
                best_diff = diff
                best_idx = idx
            if int(cand["timeMs"]) - l_time > 1200:
                break
        if best_idx != -1:
            m_txt = trans_lines[best_idx]["text"]
            if m_txt != line["text"]:
                line["translation"] = m_txt
                used.add(best_idx)
                matched_count += 1
    return matched_count


def build_lyric_payload(
    *,
    platform: str,
    lrc: str = "",
    tlyric: str = "",
    yrc: str = "",
    qrc: str = "",
    borrowed_from_other: bool = False,
) -> dict[str, Any]:
    primary_raw: list[dict[str, Any]] = []
    has_real_word_timing = False

    if yrc and yrc.strip():
        y_lines = _parse_yrc_lines(yrc)
        if any(l.get("words") for l in y_lines):
            primary_raw = y_lines
            has_real_word_timing = True

    if not has_real_word_timing and qrc and qrc.strip():
        q_lines = _parse_qrc_lines(qrc)
        if any(l.get("words") for l in q_lines):
            primary_raw = q_lines
            has_real_word_timing = True

    if not primary_raw and lrc and lrc.strip():
        # Check if lrc itself happens to be QRC/ms-word format
        if re.search(r"\[\d+,\d+\]", lrc) and re.search(r"\(\d+,\d+\)", lrc):
            q_lines = _parse_qrc_lines(lrc)
            if any(l.get("words") for l in q_lines):
                primary_raw = q_lines
                has_real_word_timing = True
        if not primary_raw:
            primary_raw = _parse_standard_lrc(lrc)

    lines: list[dict[str, Any]] = []
    for idx, item in enumerate(primary_raw):
        next_item = primary_raw[idx + 1] if idx + 1 < len(primary_raw) else None
        gap = (
            max(400, int(next_item["timeMs"]) - int(item["timeMs"]))
            if next_item
            else 4200
        )
        comp_dur = (
            int(item["durationMs"])
            if item.get("durationMs") and int(item["durationMs"]) > 0
            else max(500, min(7500, int(round(gap * 0.92))))
        )
        words = (
            item["words"]
            if item.get("words")
            else _build_simulated_words(int(item["timeMs"]), comp_dur, item["text"])
        )
        lines.append(
            {
                "timeMs": int(item["timeMs"]),
                "durationMs": comp_dur,
                "text": item["text"],
                "words": words,
            }
        )

    if tlyric and tlyric.strip() and lines:
        trans_lines = _parse_standard_lrc(tlyric)
        _align_translations(lines, trans_lines)

    return {
        "lines": lines,
        "sourcePlatform": platform,
        "borrowedFromOther": borrowed_from_other,
        "hasWordTiming": has_real_word_timing,
    }


# ======================================================================
# DualSourceAggregator Engine
# ======================================================================


class DualSourceEngine:
    """Async dual-source music provider engine (NetEase Cloud Music + QQ Music)."""

    def __init__(self, store: VaultStore = vault_store, server_port: int = 0) -> None:
        self._store = store
        self._server_port = server_port
        self._clients: dict[int, httpx.AsyncClient] = {}

    @property
    def server_port(self) -> int:
        return self._server_port

    def set_server_port(self, port: int) -> None:
        self._server_port = port

    def _client(self) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        loop_id = id(loop)
        client = self._clients.get(loop_id)
        if client is None or client.is_closed:
            client = httpx.AsyncClient(
                timeout=8.0,
                follow_redirects=True,
                headers={"User-Agent": CHROME_UA},
            )
            self._clients[loop_id] = client
        return client

    async def aclose(self) -> None:
        for client in list(self._clients.values()):
            if not client.is_closed:
                await client.aclose()
        self._clients.clear()

    def wrap_proxy_audio_url(self, raw_url: str, platform: str) -> str:
        if not raw_url:
            return ""
        if self._server_port <= 0 or "/api/proxy/audio?" in raw_url:
            return raw_url
        encoded = urllib.parse.quote(raw_url, safe="")
        return (
            f"http://127.0.0.1:{self._server_port}/api/proxy/audio"
            f"?target={encoded}&platform={urllib.parse.quote(platform)}"
        )

    # ------------------------------------------------------------------
    # NetEase Cloud Music Low-Level & Mapping
    # ------------------------------------------------------------------
    def _netease_headers(self, raw_cookie: str) -> dict[str, str]:
        return {
            "User-Agent": CHROME_UA,
            "Referer": "https://music.163.com/",
            "Origin": "https://music.163.com",
            "Accept": "application/json, text/plain, */*",
            "Cookie": build_netease_cookie(raw_cookie),
        }

    async def _netease_json(
        self,
        url: str,
        raw_cookie: str,
        *,
        method: str = "GET",
        form: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        final_url = append_netease_csrf(url, raw_cookie)
        headers = self._netease_headers(raw_cookie)
        try:
            client = self._client()
            if method.upper() == "POST" or form is not None:
                resp = await client.post(final_url, data=form or {}, headers=headers)
            else:
                resp = await client.get(final_url, headers=headers)
            if resp.status_code != 200:
                return None
            return resp.json()
        except Exception:
            return None

    def _map_netease_song(
        self,
        song: dict[str, Any],
        priv_map: dict[str, dict[str, Any]] | None = None,
    ) -> dict[str, Any] | None:
        if not isinstance(song, dict) or song.get("id") is None:
            return None
        sid = str(song["id"]).strip()
        title = str(song.get("name") or "").strip()
        if not sid or not title:
            return None

        raw_artists = song.get("ar") or song.get("artists") or []
        artists = [
            str(a.get("name") or "").strip()
            for a in raw_artists
            if isinstance(a, dict) and str(a.get("name") or "").strip()
        ] or ["未知艺术家"]

        al = song.get("al") or song.get("album") or {}
        album = str(al.get("name") or "").strip() if isinstance(al, dict) else ""
        raw_cover = str(al.get("picUrl") or "").strip() if isinstance(al, dict) else ""
        cover_url = normalize_https_url(raw_cover, "300y300")
        duration_ms = max(0, int(song.get("dt") or song.get("duration") or 0))

        priv = song.get("privilege")
        if not isinstance(priv, dict) and priv_map:
            priv = priv_map.get(sid)
        priv = priv if isinstance(priv, dict) else {}

        fee = int(song.get("fee") if song.get("fee") is not None else (priv.get("fee") or 0))
        st = int(priv.get("st") if priv.get("st") is not None else (song.get("st") or 0))

        no_copyright = song.get("noCopyrightRcmd") is not None or (
            st < 0 and fee not in (1, 4)
        )
        unpurchased_album = fee == 4 and int(priv.get("pl") or 0) <= 0
        pl_br = priv.get("pl")
        free_priv = priv.get("freeTrialPrivilege") or {}
        preview_only = (
            not no_copyright
            and fee == 1
            and (
                (pl_br is not None and int(pl_br) == 0)
                or (
                    bool(free_priv.get("resConsumable"))
                    and int(priv.get("payed") or 0) == 0
                    and int(pl_br or 0) <= 128000
                )
            )
        )
        playable = not no_copyright and not unpurchased_album

        max_br = int(priv.get("maxbr") or 0)
        if priv.get("maxBrLevel") == "hires" or song.get("hr"):
            quality_tag = "Hi-Res"
        elif max_br >= 999000 or song.get("sq"):
            quality_tag = "SQ"
        elif max_br >= 320000 or song.get("h"):
            quality_tag = "HQ"
        else:
            quality_tag = "STD"
        if fee == 1 and preview_only:
            quality_tag = "VIP"

        track: dict[str, Any] = {
            "uid": f"netease:{sid}",
            "platform": "netease",
            "id": sid,
            "title": title,
            "artists": artists,
            "album": album,
            "coverUrl": cover_url,
            "durationMs": duration_ms,
            "playable": playable,
            "qualityTag": quality_tag,
        }
        if preview_only:
            track["previewOnly"] = True
        return track

    async def get_netease_account(self, raw_cookie: str | None = None) -> dict[str, Any]:
        cookie = raw_cookie if raw_cookie is not None else self._store.get_cookie("netease")
        has_token = "MUSIC_U" in parse_cookie_map(cookie)
        if not cookie.strip():
            return {"platform": "netease", "loggedIn": False}

        data = await self._netease_json(
            "https://music.163.com/api/nuser/account/get", cookie
        )
        profile = data.get("profile") if isinstance(data, dict) else None
        account = data.get("account") if isinstance(data, dict) else None
        is_anon = bool(isinstance(account, dict) and account.get("anonimousUser"))

        if not isinstance(profile, dict) or not profile.get("userId") or is_anon:
            res: dict[str, Any] = {"platform": "netease", "loggedIn": False}
            if has_token:
                res["expiredWarning"] = True
            return res

        raw_vip = int(
            profile.get("vipType")
            or (account.get("vipType") if isinstance(account, dict) else 0)
            or 0
        )
        if raw_vip >= 11:
            vip_label = "黑胶VIP"
        elif raw_vip > 0:
            vip_label = "音乐包"
        else:
            vip_label = "普通用户"

        uid_str = str(profile["userId"])
        return {
            "platform": "netease",
            "loggedIn": True,
            "nickname": str(profile.get("nickname") or f"云村用户 {uid_str}"),
            "avatarUrl": normalize_https_url(profile.get("avatarUrl"), "120y120"),
            "userId": uid_str,
            "vipType": vip_label,
        }

    async def get_netease_song_details(
        self, ids: list[str], raw_cookie: str
    ) -> list[dict[str, Any]]:
        clean_ids = [i.strip() for i in ids if i.strip().isdigit()]
        if not clean_ids:
            return []
        c_param = json.dumps([{"id": int(i)} for i in clean_ids])
        ids_param = json.dumps([int(i) for i in clean_ids])
        data = await self._netease_json(
            "https://music.163.com/api/v3/song/detail",
            raw_cookie,
            method="POST",
            form={"c": c_param, "ids": ids_param},
        )
        if not isinstance(data, dict):
            return []
        priv_map: dict[str, dict[str, Any]] = {}
        for p in data.get("privileges") or []:
            if isinstance(p, dict) and p.get("id") is not None:
                priv_map[str(p["id"])] = p
        by_id: dict[str, dict[str, Any]] = {}
        for s in data.get("songs") or []:
            mapped = self._map_netease_song(s, priv_map)
            if mapped:
                by_id[mapped["id"]] = mapped
        return [by_id[i] for i in clean_ids if i in by_id]

    async def search_netease(
        self, query: str, limit: int = 25, offset: int = 0
    ) -> list[dict[str, Any]]:
        kw = (query or "").strip()
        if not kw:
            return []
        cookie = self._store.get_cookie("netease")
        data = await self._netease_json(
            "https://music.163.com/api/cloudsearch/pc",
            cookie,
            method="POST",
            form={
                "s": kw,
                "type": "1",
                "limit": str(limit),
                "offset": str(offset),
                "total": "true",
            },
        )
        songs = (
            data.get("result", {}).get("songs")
            if isinstance(data, dict) and isinstance(data.get("result"), dict)
            else None
        )
        if isinstance(songs, list) and songs:
            out = [t for s in songs if (t := self._map_netease_song(s)) is not None]
            if out:
                return self._store.annotate_liked(out)

        # Fallback: /api/search/get/web
        fb = await self._netease_json(
            "https://music.163.com/api/search/get/web",
            cookie,
            method="POST",
            form={
                "s": kw,
                "type": "1",
                "limit": str(limit),
                "offset": str(offset),
                "total": "true",
            },
        )
        web_songs = (
            fb.get("result", {}).get("songs")
            if isinstance(fb, dict) and isinstance(fb.get("result"), dict)
            else None
        )
        if not isinstance(web_songs, list) or not web_songs:
            return []
        ids = [str(s.get("id")) for s in web_songs[:limit] if isinstance(s, dict) and s.get("id")]
        enriched = await self.get_netease_song_details(ids, cookie)
        if enriched:
            return self._store.annotate_liked(enriched)
        basic = [t for s in web_songs if (t := self._map_netease_song(s)) is not None]
        return self._store.annotate_liked(basic)

    async def get_netease_stream(self, track_id: str) -> dict[str, Any]:
        cid = (track_id or "").strip()
        if not cid:
            return {"url": "", "isPreview30s": False, "qualityLabel": "无音源"}
        cookie = self._store.get_cookie("netease")

        def _fmt_quality(item: dict[str, Any]) -> str:
            level = str(item.get("level") or "").lower()
            ftype = str(item.get("type") or "").upper()
            br = int(item.get("br") or 0)
            if level == "hires" or br > 1_000_000:
                base = "Hi-Res 无损"
            elif level == "lossless" or ftype == "FLAC" or br >= 700_000:
                base = "FLAC 无损"
            elif level == "exhigh" or br >= 300_000:
                base = "320k HQ"
            elif level == "higher" or br >= 190_000:
                base = "192k 高品"
            else:
                base = "128k 标准"
            if item.get("freeTrialInfo") is not None:
                return f"{base} · 30s试听"
            return base

        ids_q = urllib.parse.quote(f"[{cid}]")
        v1_url = (
            f"https://music.163.com/api/song/enhance/player/url/v1"
            f"?ids={ids_q}&level=exhigh&encodeType=flac"
        )
        v1 = await self._netease_json(v1_url, cookie)
        v1_list = v1.get("data") if isinstance(v1, dict) else None
        if isinstance(v1_list, list) and v1_list and isinstance(v1_list[0], dict):
            item = v1_list[0]
            if item.get("url"):
                return {
                    "url": normalize_https_url(str(item["url"])),
                    "isPreview30s": item.get("freeTrialInfo") is not None,
                    "qualityLabel": _fmt_quality(item),
                }

        # Legacy fallback
        fb_url = (
            f"https://music.163.com/api/song/enhance/player/url"
            f"?ids={ids_q}&br=320000"
        )
        fb = await self._netease_json(fb_url, cookie)
        fb_list = fb.get("data") if isinstance(fb, dict) else None
        if isinstance(fb_list, list) and fb_list and isinstance(fb_list[0], dict):
            item = fb_list[0]
            if item.get("url"):
                return {
                    "url": normalize_https_url(str(item["url"])),
                    "isPreview30s": item.get("freeTrialInfo") is not None,
                    "qualityLabel": _fmt_quality(item),
                }

        return {"url": "", "isPreview30s": False, "qualityLabel": "无版权/受限"}

    async def get_netease_raw_lyrics(self, track_id: str) -> dict[str, str]:
        cookie = self._store.get_cookie("netease")
        url = (
            f"https://music.163.com/api/song/lyric"
            f"?id={urllib.parse.quote(track_id.strip())}&lv=-1&kv=-1&tv=-1&yv=-1"
        )
        data = await self._netease_json(url, cookie)
        if not isinstance(data, dict):
            return {}
        return {
            "lrc": str((data.get("lrc") or {}).get("lyric") or ""),
            "tlyric": str((data.get("tlyric") or {}).get("lyric") or ""),
            "yrc": str((data.get("yrc") or {}).get("lyric") or ""),
        }

    async def get_netease_user_playlists(self) -> list[dict[str, Any]]:
        cookie = self._store.get_cookie("netease")
        if not cookie.strip():
            return []
        acc = await self.get_netease_account(cookie)
        uid = str(acc.get("userId") or "")
        if not acc.get("loggedIn") or not uid:
            return []

        url = (
            f"https://music.163.com/api/user/playlist"
            f"?uid={urllib.parse.quote(uid)}&limit=100&offset=0"
        )
        data = await self._netease_json(url, cookie)
        raw_list = data.get("playlist") if isinstance(data, dict) else None
        if not isinstance(raw_list, list):
            return []

        results: list[dict[str, Any]] = []
        for pl in raw_list:
            if not isinstance(pl, dict) or pl.get("id") is None:
                continue
            remote_id = str(pl["id"])
            full_id = f"netease:{remote_id}"
            creator = pl.get("creator") if isinstance(pl.get("creator"), dict) else {}
            owner_id = str(pl.get("userId") or creator.get("userId") or "")
            is_fav = int(pl.get("specialType") or 0) == 5
            extras_count = len(self._store.get_hybrid_extras(full_id))
            item: dict[str, Any] = {
                "id": full_id,
                "kind": "netease",
                "platform": "netease",
                "remoteId": remote_id,
                "name": "我喜欢的音乐 · 网易云"
                if is_fav
                else str(pl.get("name") or "网易云歌单"),
                "trackCount": int(pl.get("trackCount") or 0) + extras_count,
                "editable": owner_id == uid,
            }
            if pl.get("description"):
                item["description"] = str(pl["description"])
            cover = normalize_https_url(pl.get("coverImgUrl"), "300y300")
            if cover:
                item["coverUrl"] = cover
            if is_fav:
                item["isFavoriteList"] = True
            results.append(item)
        return results

    def _merge_extras(
        self,
        pid: str,
        tracks: list[dict[str, Any]],
        *,
        remote_confirmed: bool = False,
    ) -> list[dict[str, Any]]:
        if remote_confirmed:
            self._store.reconcile_hybrid_extras(
                pid, [str(t.get("uid") or "") for t in tracks]
            )
        remote = {t["uid"] for t in tracks}
        extras = [t for t in self._store.get_hybrid_extras(pid) if t["uid"] not in remote]
        return self._store.annotate_liked(extras + tracks)

    async def get_netease_playlist_detail(
        self, remote_id: str
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        cookie = self._store.get_cookie("netease")
        clean_id = remote_id.strip()
        full_id = f"netease:{clean_id}"
        url = f"https://music.163.com/api/v6/playlist/detail?id={urllib.parse.quote(clean_id)}&n=1000"
        data = await self._netease_json(
            url,
            cookie,
            method="POST",
            form={"id": clean_id, "n": "1000", "s": "0"},
        )
        pl = data.get("playlist") if isinstance(data, dict) else None
        if not isinstance(pl, dict):
            extras = self._store.get_hybrid_extras(full_id)
            return (
                {
                    "id": full_id,
                    "kind": "netease",
                    "platform": "netease",
                    "remoteId": clean_id,
                    "name": "网易云歌单",
                    "trackCount": len(extras),
                },
                extras,
            )

        priv_map: dict[str, dict[str, Any]] = {}
        for p in (data.get("privileges") if isinstance(data, dict) else None) or []:
            if isinstance(p, dict) and p.get("id") is not None:
                priv_map[str(p["id"])] = p

        inline_raw = pl.get("tracks") if isinstance(pl.get("tracks"), list) else []
        track_ids = [
            str(t["id"])
            for t in (pl.get("trackIds") or [])
            if isinstance(t, dict) and t.get("id") is not None
        ]

        tracks: list[dict[str, Any]] = []
        if len(track_ids) > len(inline_raw):
            target_ids = track_ids[:250]
            inline_map: dict[str, dict[str, Any]] = {}
            for raw in inline_raw:
                mapped = self._map_netease_song(raw, priv_map)
                if mapped:
                    inline_map[mapped["id"]] = mapped
            missing = [tid for tid in target_ids if tid not in inline_map]
            if missing:
                fetched = await self.get_netease_song_details(missing, cookie)
                for ft in fetched:
                    inline_map[ft["id"]] = ft
            tracks = [inline_map[tid] for tid in target_ids if tid in inline_map]
        else:
            for raw in inline_raw:
                mapped = self._map_netease_song(raw, priv_map)
                if mapped:
                    tracks.append(mapped)

        merged_tracks = self._merge_extras(full_id, tracks, remote_confirmed=True)

        is_fav = int(pl.get("specialType") or 0) == 5
        meta: dict[str, Any] = {
            "id": full_id,
            "kind": "netease",
            "platform": "netease",
            "remoteId": clean_id,
            "name": "我喜欢的音乐 · 网易云"
            if is_fav
            else str(pl.get("name") or "网易云歌单"),
            "trackCount": int(pl.get("trackCount") or len(tracks)) + len(merged_tracks) - len(tracks),
            "remoteCountConfirmed": True,
            "editable": True,
        }
        if pl.get("description"):
            meta["description"] = str(pl["description"])
        cover = normalize_https_url(pl.get("coverImgUrl"), "300y300")
        if cover:
            meta["coverUrl"] = cover
        if is_fav:
            meta["isFavoriteList"] = True
        return meta, merged_tracks

    async def manipulate_netease_playlist(
        self, remote_id: str, op: str, track_id: str
    ) -> bool:
        cookie = self._store.get_cookie("netease")
        if not cookie.strip():
            return False
        data = await self._netease_json(
            "https://music.163.com/api/playlist/manipulate/tracks",
            cookie,
            method="POST",
            form={
                "op": op,
                "pid": remote_id.strip(),
                "trackIds": json.dumps([track_id.strip()]),
                "imme": "true",
            },
        )
        code = data.get("code") if isinstance(data, dict) else None
        return code == 200 or (op == "add" and code == 502)

    async def like_netease_track(self, track_id: str, liked: bool) -> bool:
        cookie = self._store.get_cookie("netease")
        if not cookie.strip():
            return False
        like_str = "true" if liked else "false"
        url = (
            f"https://music.163.com/api/radio/like"
            f"?alg=itembased&trackId={urllib.parse.quote(track_id.strip())}"
            f"&like={like_str}&time=25"
        )
        data = await self._netease_json(
            url,
            cookie,
            method="POST",
            form={"trackId": track_id.strip(), "like": like_str},
        )
        return isinstance(data, dict) and data.get("code") == 200

    async def rename_netease_playlist(self, remote_id: str, new_name: str) -> bool:
        cookie = self._store.get_cookie("netease")
        if not cookie.strip():
            return False
        data = await self._netease_json(
            "https://music.163.com/api/playlist/update/name",
            cookie,
            method="POST",
            form={"id": remote_id.strip(), "name": new_name.strip()},
        )
        return isinstance(data, dict) and data.get("code") == 200

    async def delete_netease_playlist(self, remote_id: str) -> bool:
        cookie = self._store.get_cookie("netease")
        if not cookie.strip():
            return False
        data = await self._netease_json(
            "https://music.163.com/api/playlist/delete",
            cookie,
            method="POST",
            form={"ids": f"[{remote_id.strip()}]"},
        )
        return isinstance(data, dict) and data.get("code") == 200

    # ------------------------------------------------------------------
    # QQ Music Low-Level & Mapping
    # ------------------------------------------------------------------
    def _qq_headers(self, raw_cookie: str, referer: str = "https://y.qq.com/") -> dict[str, str]:
        headers = {
            "User-Agent": CHROME_UA,
            "Referer": referer,
            "Origin": "https://y.qq.com",
            "Accept": "application/json, text/plain, */*",
        }
        if raw_cookie.strip():
            headers["Cookie"] = raw_cookie.strip()
        return headers

    async def _qq_musicu(
        self, payload: dict[str, Any], raw_cookie: str
    ) -> dict[str, Any] | None:
        uin = extract_qq_uin(raw_cookie) or "0"
        gtk = compute_qq_gtk(raw_cookie)
        comm = {
            "ct": 24,
            "cv": 0,
            "format": "json",
            "inCharset": "utf-8",
            "outCharset": "utf-8",
            "uin": int(uin) if uin.isdigit() else 0,
            "g_tk": gtk,
        }
        body = {"comm": comm, **payload}
        url = f"https://u.y.qq.com/cgi-bin/musicu.fcg?g_tk={gtk}"
        try:
            resp = await self._client().post(
                url,
                json=body,
                headers=self._qq_headers(raw_cookie),
            )
            if resp.status_code != 200:
                return None
            return resp.json()
        except Exception:
            return None

    def _map_qq_song(self, song: dict[str, Any]) -> dict[str, Any] | None:
        if not isinstance(song, dict):
            return None
        mid = str(song.get("mid") or song.get("songmid") or "").strip()
        title = str(
            song.get("title") or song.get("name") or song.get("songname") or ""
        ).strip()
        if not mid or not title:
            return None

        numeric_id = str(song.get("id") or song.get("songid") or "").strip()
        file_info = song.get("file") if isinstance(song.get("file"), dict) else {}
        media_mid = str(file_info.get("media_mid") or mid).strip()

        raw_singers = song.get("singer") or []
        artists = [
            str(s.get("name") or s.get("title") or "").strip()
            for s in raw_singers
            if isinstance(s, dict)
            and str(s.get("name") or s.get("title") or "").strip()
        ] or ["未知艺术家"]

        album_obj = song.get("album") if isinstance(song.get("album"), dict) else {}
        album_name = str(
            album_obj.get("name")
            or album_obj.get("title")
            or song.get("albumname")
            or ""
        ).strip()
        album_mid = str(
            album_obj.get("mid") or song.get("albummid") or ""
        ).strip()
        if album_mid and album_mid != "00000000000000":
            cover_url = f"https://y.gtimg.cn/music/photo_new/T002R300x300M000{album_mid}.jpg"
        elif raw_singers and isinstance(raw_singers[0], dict) and raw_singers[0].get("mid"):
            smid = str(raw_singers[0]["mid"])
            cover_url = f"https://y.gtimg.cn/music/photo_new/T001R300x300M000{smid}.jpg"
        else:
            cover_url = ""

        duration_ms = max(0, int(song.get("interval") or 0) * 1000)

        pay = song.get("pay") if isinstance(song.get("pay"), dict) else {}
        pay_play = int(pay.get("pay_play") if pay.get("pay_play") is not None else (song.get("payplay") or 0))
        action = song.get("action") if isinstance(song.get("action"), dict) else {}
        switch_bits = int(action.get("switch") or song.get("switch") or 0)

        # switch == 0 or bit check: bit 1 / 63673 indicates normal stream existence; 81/65536 = disabled
        playable = True
        if switch_bits in (81, 65536):
            playable = False

        has_cookie_auth = bool(extract_qq_auth_key(self._store.get_cookie("qqmusic")))
        preview_only = bool(pay_play == 1 and not has_cookie_auth)

        size_hires = int(file_info.get("size_hires") or 0)
        size_flac = int(file_info.get("size_flac") or song.get("sizeflac") or 0)
        size_320 = int(file_info.get("size_320mp3") or song.get("size320") or 0)
        if size_hires > 0:
            quality_tag = "Hi-Res"
        elif size_flac > 0:
            quality_tag = "SQ"
        elif size_320 > 0:
            quality_tag = "HQ"
        else:
            quality_tag = "STD"
        if pay_play == 1 and preview_only:
            quality_tag = "VIP"

        track: dict[str, Any] = {
            "uid": f"qqmusic:{mid}",
            "platform": "qqmusic",
            "id": mid,
            "title": title,
            "artists": artists,
            "album": album_name,
            "coverUrl": cover_url,
            "durationMs": duration_ms,
            "playable": playable,
            "qualityTag": quality_tag,
        }
        if numeric_id:
            track["extraId"] = numeric_id
        elif media_mid and media_mid != mid:
            track["extraId"] = media_mid
        if preview_only:
            track["previewOnly"] = True
        return track

    async def get_qq_account(self, raw_cookie: str | None = None) -> dict[str, Any]:
        cookie = raw_cookie if raw_cookie is not None else self._store.get_cookie("qqmusic")
        if not cookie.strip():
            return {"platform": "qqmusic", "loggedIn": False}

        uin = extract_qq_uin(cookie)
        auth_key = extract_qq_auth_key(cookie)
        if not uin or not auth_key:
            return {
                "platform": "qqmusic",
                "loggedIn": False,
                "expiredWarning": True if cookie.strip() else False,
            }

        gtk = compute_qq_gtk(cookie)
        profile_url = (
            f"https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg"
            f"?cid=205360838&userid={urllib.parse.quote(uin)}"
            f"&reqfrom=1&g_tk={gtk}&loginUin={urllib.parse.quote(uin)}&format=json"
        )
        nickname = f"QQ音乐 {uin}"
        avatar_url = f"https://q1.qlogo.cn/g?b=qq&nk={urllib.parse.quote(uin)}&s=100"
        vip_type = "登录用户"

        try:
            resp = await self._client().get(
                profile_url,
                headers=self._qq_headers(cookie, "https://y.qq.com/n/ryqq/profile"),
            )
            parsed = strip_jsonp(resp.text)
            if isinstance(parsed, dict):
                code = int(parsed.get("code") or 0)
                if code in (1000, -1000):
                    return {
                        "platform": "qqmusic",
                        "loggedIn": False,
                        "expiredWarning": True,
                    }
                creator = (parsed.get("data") or {}).get("creator")
                if isinstance(creator, dict):
                    if creator.get("nick"):
                        nickname = html.unescape(str(creator["nick"]).strip())
                    if creator.get("headpic"):
                        avatar_url = normalize_https_url(str(creator["headpic"]))
                    cfinfo = creator.get("cfinfo") or {}
                    lvinfo = creator.get("lvinfo")
                    if creator.get("isVip") or (isinstance(lvinfo, list) and lvinfo):
                        vip_type = "绿钻VIP"
                    elif isinstance(cfinfo, dict) and cfinfo.get("vip"):
                        vip_type = "绿钻VIP"
        except Exception:
            pass

        return {
            "platform": "qqmusic",
            "loggedIn": True,
            "nickname": nickname,
            "avatarUrl": avatar_url,
            "userId": uin,
            "vipType": vip_type,
        }

    async def search_qqmusic(
        self, query: str, limit: int = 25, page: int = 1
    ) -> list[dict[str, Any]]:
        kw = (query or "").strip()
        if not kw:
            return []
        cookie = self._store.get_cookie("qqmusic")
        payload = {
            "req_1": {
                "module": "music.search.SearchCgiService",
                "method": "DoSearchForQQMusicDesktop",
                "param": {
                    "num_per_page": limit,
                    "page_num": page,
                    "query": kw,
                    "search_type": 0,
                },
            }
        }
        data = await self._qq_musicu(payload, cookie)
        song_list = (
            (((data or {}).get("req_1") or {}).get("data") or {})
            .get("body", {})
            .get("song", {})
            .get("list")
        )
        if isinstance(song_list, list) and song_list:
            tracks = [t for s in song_list if (t := self._map_qq_song(s)) is not None]
            return self._store.annotate_liked(tracks)

        # Fallback: client_search_cp.fcg
        gtk = compute_qq_gtk(cookie)
        fb_url = (
            f"https://c.y.qq.com/soso/fcgi-bin/client_search_cp"
            f"?ct=24&qqmusic_ver=1298&new_json=1&remoteplace=txt.yqq.song"
            f"&t=0&aggr=1&cr=1&p={page}&n={limit}"
            f"&w={urllib.parse.quote(kw)}&format=json&inCharset=utf8&outCharset=utf-8&g_tk={gtk}"
        )
        try:
            resp = await self._client().get(fb_url, headers=self._qq_headers(cookie))
            fb_json = strip_jsonp(resp.text)
            fb_songs = (((fb_json or {}).get("data") or {}).get("song") or {}).get("list")
            if isinstance(fb_songs, list):
                tracks = [t for s in fb_songs if (t := self._map_qq_song(s)) is not None]
                return self._store.annotate_liked(tracks)
        except Exception:
            pass
        return []

    async def get_qq_stream(self, songmid: str) -> dict[str, Any]:
        mid = (songmid or "").strip()
        if not mid:
            return {"url": "", "isPreview30s": False, "qualityLabel": "无音源"}
        cookie = self._store.get_cookie("qqmusic")
        uin = extract_qq_uin(cookie) or "0"
        guid = str(random.randint(1000000000, 9999999999))

        has_auth = bool(extract_qq_auth_key(cookie))
        candidates: list[tuple[str, str]] = []
        if has_auth:
            candidates.append((f"F000{mid}.flac", "FLAC 无损"))
            candidates.append((f"M800{mid}.mp3", "320k HQ"))
        candidates.append((f"M500{mid}.mp3", "128k 标准"))
        candidates.append((f"C400{mid}.m4a", "AAC 高品"))

        req_payload: dict[str, Any] = {
            "req_vkey_default": {
                "module": "vkey.GetVkeyServer",
                "method": "CgiGetVkey",
                "param": {
                    "guid": guid,
                    "songmid": [mid],
                    "songtype": [0],
                    "uin": uin,
                    "loginflag": 1 if has_auth else 0,
                    "platform": "20",
                },
            },
            "req_vkey_hq": {
                "module": "vkey.GetVkeyServer",
                "method": "CgiGetVkey",
                "param": {
                    "guid": guid,
                    "filename": [c[0] for c in candidates],
                    "songmid": [mid] * len(candidates),
                    "songtype": [0] * len(candidates),
                    "uin": uin,
                    "loginflag": 1 if has_auth else 0,
                    "platform": "20",
                },
            },
        }
        data = await self._qq_musicu(req_payload, cookie)
        if not isinstance(data, dict):
            return {"url": "", "isPreview30s": False, "qualityLabel": "网络超时"}

        def _pick_sip(vdata: dict[str, Any]) -> str:
            sips = vdata.get("sip")
            if isinstance(sips, list) and sips:
                for s in sips:
                    if isinstance(s, str) and s.strip():
                        return normalize_https_url(s.strip())
            return "https://ws.stream.qqmusic.qq.com/"

        # First check explicit quality candidates in priority order
        hq_data = ((data.get("req_vkey_hq") or {}).get("data")) or {}
        if isinstance(hq_data, dict):
            sip = _pick_sip(hq_data)
            info_list = hq_data.get("midurlinfo")
            if isinstance(info_list, list):
                for idx, (_, q_label) in enumerate(candidates):
                    if idx < len(info_list) and isinstance(info_list[idx], dict):
                        purl = str(info_list[idx].get("purl") or "").strip()
                        if purl:
                            full_url = sip.rstrip("/") + "/" + purl.lstrip("/")
                            is_trial = purl.startswith(("RS02", "O400"))
                            return {
                                "url": full_url,
                                "isPreview30s": is_trial,
                                "qualityLabel": f"{q_label} · 试听" if is_trial else q_label,
                            }

        # Check default CgiGetVkey response
        def_data = ((data.get("req_vkey_default") or {}).get("data")) or {}
        if isinstance(def_data, dict):
            sip = _pick_sip(def_data)
            info_list = def_data.get("midurlinfo")
            if isinstance(info_list, list) and info_list and isinstance(info_list[0], dict):
                purl = str(info_list[0].get("purl") or "").strip()
                if purl:
                    full_url = sip.rstrip("/") + "/" + purl.lstrip("/")
                    is_trial = purl.startswith(("RS02", "O400"))
                    q_label = "AAC 96k · 试听" if is_trial else "AAC 高品"
                    return {
                        "url": full_url,
                        "isPreview30s": is_trial,
                        "qualityLabel": q_label,
                    }

        return {"url": "", "isPreview30s": False, "qualityLabel": "VIP或无版权"}

    async def get_qq_raw_lyrics(self, songmid: str) -> dict[str, str]:
        mid = (songmid or "").strip()
        if not mid:
            return {}
        cookie = self._store.get_cookie("qqmusic")
        gtk = compute_qq_gtk(cookie)
        url = (
            f"https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg"
            f"?songmid={urllib.parse.quote(mid)}&format=json&nobase64=0&g_tk={gtk}"
        )
        try:
            resp = await self._client().get(url, headers=self._qq_headers(cookie))
            parsed = strip_jsonp(resp.text)
            if not isinstance(parsed, dict):
                return {}

            def _b64_decode(val: Any) -> str:
                raw = str(val or "").strip()
                if not raw:
                    return ""
                if "[" in raw and ":" in raw:
                    return raw
                try:
                    padded = raw + ("=" * (-len(raw) % 4))
                    return base64.b64decode(padded).decode("utf-8", errors="replace")
                except Exception:
                    return raw

            return {
                "lrc": _b64_decode(parsed.get("lyric")),
                "tlyric": _b64_decode(parsed.get("trans")),
            }
        except Exception:
            return {}

    async def get_qq_user_playlists(self) -> list[dict[str, Any]]:
        cookie = self._store.get_cookie("qqmusic")
        uin = extract_qq_uin(cookie)
        auth_key = extract_qq_auth_key(cookie)
        if not uin or not auth_key:
            return []

        gtk = compute_qq_gtk(cookie)
        url = (
            f"https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg"
            f"?cid=205360838&userid={urllib.parse.quote(uin)}"
            f"&reqfrom=1&g_tk={gtk}&loginUin={urllib.parse.quote(uin)}&format=json"
        )
        results: list[dict[str, Any]] = []
        try:
            resp = await self._client().get(
                url, headers=self._qq_headers(cookie, "https://y.qq.com/n/ryqq/profile")
            )
            parsed = strip_jsonp(resp.text)
            data = (parsed or {}).get("data") if isinstance(parsed, dict) else None
            if not isinstance(data, dict):
                return []

            # "我喜欢" favorite music list
            for fav in data.get("mymusic") or []:
                if not isinstance(fav, dict):
                    continue
                disstid = str(fav.get("id") or "").strip()
                if not disstid or disstid == "0":
                    continue
                full_id = f"qqmusic:{disstid}"
                extras_cnt = len(self._store.get_hybrid_extras(full_id))
                cnt = int(fav.get("num0") or fav.get("num") or 0) + extras_cnt
                item: dict[str, Any] = {
                    "id": full_id,
                    "kind": "qqmusic",
                    "platform": "qqmusic",
                    "remoteId": disstid,
                    "name": "我喜欢 · QQ音乐",
                    "trackCount": cnt,
                    "isFavoriteList": True,
                    "editable": True,
                }
                pic = normalize_https_url(fav.get("laypic") or fav.get("picurl"))
                if pic:
                    item["coverUrl"] = pic
                results.append(item)
                break

            # User created playlists
            mydiss = (data.get("mydiss") or {}).get("list") or []
            for pl in mydiss:
                if not isinstance(pl, dict):
                    continue
                disstid = str(pl.get("dissid") or "").strip()
                if not disstid:
                    continue
                full_id = f"qqmusic:{disstid}"
                if any(r["id"] == full_id for r in results):
                    continue
                extras_cnt = len(self._store.get_hybrid_extras(full_id))
                subtitle = str(pl.get("subtitle") or "")
                cnt_match = re.search(r"(\d+)", subtitle)
                base_cnt = int(pl.get("song_cnt") or (cnt_match.group(1) if cnt_match else 0))
                item = {
                    "id": full_id,
                    "kind": "qqmusic",
                    "platform": "qqmusic",
                    "remoteId": disstid,
                    "name": html.unescape(str(pl.get("title") or "QQ音乐歌单")),
                    "trackCount": base_cnt + extras_cnt,
                    "editable": True,
                }
                pic = normalize_https_url(pl.get("picurl"))
                if pic:
                    item["coverUrl"] = pic
                results.append(item)
        except Exception:
            pass
        return results

    async def get_qq_playlist_detail(
        self, disstid: str
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        cookie = self._store.get_cookie("qqmusic")
        uin = extract_qq_uin(cookie) or "0"
        gtk = compute_qq_gtk(cookie)
        clean_id = disstid.strip()
        full_id = f"qqmusic:{clean_id}"
        url = (
            f"https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg"
            f"?type=1&json=1&utf8=1&onlysong=0&new_format=1"
            f"&disstid={urllib.parse.quote(clean_id)}&g_tk={gtk}"
            f"&loginUin={urllib.parse.quote(uin)}&format=json&inCharset=utf8&outCharset=utf-8"
        )
        tracks: list[dict[str, Any]] = []
        name = "QQ音乐歌单"
        desc = ""
        cover = ""
        remote_confirmed = False
        songlist_mapped = False

        try:
            resp = await self._client().get(
                url,
                headers=self._qq_headers(
                    cookie, f"https://y.qq.com/n/ryqq/playlist/{clean_id}"
                ),
            )
            parsed = strip_jsonp(resp.text)
            cdlist = (parsed or {}).get("cdlist") if isinstance(parsed, dict) else None
            if isinstance(cdlist, list) and cdlist and isinstance(cdlist[0], dict):
                cd = cdlist[0]
                remote_confirmed = True
                name = html.unescape(str(cd.get("dissname") or name))
                desc = html.unescape(str(cd.get("desc") or "").strip())
                cover = normalize_https_url(cd.get("logo"))
                raw_songlist = cd.get("songlist")
                if isinstance(raw_songlist, list):
                    for s in raw_songlist:
                        mapped = self._map_qq_song(s)
                        if mapped:
                            tracks.append(mapped)
                    songlist_mapped = True
        except Exception:
            pass

        merged = self._merge_extras(full_id, tracks, remote_confirmed=remote_confirmed)
        meta: dict[str, Any] = {
            "id": full_id,
            "kind": "qqmusic",
            "platform": "qqmusic",
            "remoteId": clean_id,
            "name": name,
            "trackCount": len(merged),
            "remoteCountConfirmed": remote_confirmed and songlist_mapped,
            "editable": True,
        }
        if desc:
            meta["description"] = desc
        if cover:
            meta["coverUrl"] = cover
        return meta, merged

    async def manipulate_qq_playlist(
        self, disstid: str, op: str, songmid: str
    ) -> bool:
        cookie = self._store.get_cookie("qqmusic")
        uin = extract_qq_uin(cookie)
        auth_key = extract_qq_auth_key(cookie)
        if not uin or not auth_key or not songmid.strip():
            return False
        gtk = compute_qq_gtk(cookie)
        url = f"https://c.y.qq.com/splcloud/fcgi-bin/fcg_musiclist_manipulate_cp.fcg?g_tk={gtk}"
        form = {
            "loginUin": uin,
            "hostUin": "0",
            "format": "json",
            "inCharset": "utf8",
            "outCharset": "utf-8",
            "notice": "0",
            "platform": "yqq.post",
            "needNewCode": "0",
            "uin": uin,
            "optype": "1" if op == "add" else "2",
            "disstid": disstid.strip(),
            "dirid": "201" if op == "like" else "",
            "songmidlist": songmid.strip(),
            "songtypelist": "0",
            "formsender": "4",
            "source": "153",
        }
        try:
            resp = await self._client().post(
                url,
                data=form,
                headers=self._qq_headers(cookie, "https://y.qq.com/n/ryqq/playlist"),
            )
            parsed = strip_jsonp(resp.text)
            code = parsed.get("code") if isinstance(parsed, dict) else None
            return (type(code) is int and code == 0) or (
                type(code) is str and code == "0"
            )
        except Exception:
            return False

    async def like_qq_track(self, songmid: str, liked: bool) -> bool:
        cookie = self._store.get_cookie("qqmusic")
        uin = extract_qq_uin(cookie)
        auth_key = extract_qq_auth_key(cookie)
        if not uin or not auth_key or not songmid.strip():
            return False
        gtk = compute_qq_gtk(cookie)
        url = f"https://c.y.qq.com/splcloud/fcgi-bin/fcg_musiclist_manipulate_cp.fcg?g_tk={gtk}"
        form = {
            "loginUin": uin,
            "hostUin": "0",
            "format": "json",
            "inCharset": "utf8",
            "outCharset": "utf-8",
            "notice": "0",
            "platform": "yqq.post",
            "needNewCode": "0",
            "uin": uin,
            "optype": "1" if liked else "2",
            "dirid": "201",
            "songmidlist": songmid.strip(),
            "songtypelist": "0",
            "formsender": "4",
            "source": "153",
        }
        try:
            resp = await self._client().post(
                url,
                data=form,
                headers=self._qq_headers(cookie, "https://y.qq.com/n/ryqq/profile"),
            )
            parsed = strip_jsonp(resp.text)
            code = parsed.get("code") if isinstance(parsed, dict) else None
            return (type(code) is int and code == 0) or (
                type(code) is str and code == "0"
            )
        except Exception:
            return False

    # ------------------------------------------------------------------
    # High-Level Dual-Source API Contracts (Matching NocturneAPI)
    # ------------------------------------------------------------------
    async def get_accounts(self) -> dict[str, dict[str, Any]]:
        ne, qq = await asyncio.gather(
            self.get_netease_account(),
            self.get_qq_account(),
        )
        return {"netease": ne, "qqmusic": qq}

    def _pair_cross_platform_matches(
        self,
        netease_list: list[dict[str, Any]],
        qq_list: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        ne_copy = [copy.deepcopy(t) for t in netease_list]
        qq_copy = [copy.deepcopy(t) for t in qq_list]
        matched_qq_indices: set[int] = set()

        for ne_track in ne_copy:
            best_idx = -1
            best_score = 59.9
            for idx, qq_track in enumerate(qq_copy):
                sc = score_cross_platform_candidate(ne_track, qq_track)
                if sc > best_score:
                    best_score = sc
                    best_idx = idx
            if best_idx >= 0:
                q = qq_copy[best_idx]
                ne_track["matchedAlt"] = {
                    "platform": "qqmusic",
                    "id": q["id"],
                    "extraId": q.get("extraId"),
                    "qualityTag": q.get("qualityTag"),
                    "playable": bool(q.get("playable", True)),
                    "previewOnly": q.get("previewOnly"),
                }
                if "matchedAlt" not in q:
                    q["matchedAlt"] = {
                        "platform": "netease",
                        "id": ne_track["id"],
                        "qualityTag": ne_track.get("qualityTag"),
                        "playable": bool(ne_track.get("playable", True)),
                        "previewOnly": ne_track.get("previewOnly"),
                    }
                matched_qq_indices.add(best_idx)

        merged: list[dict[str, Any]] = []
        max_len = max(len(ne_copy), len(qq_copy))
        for i in range(max_len):
            if i < len(ne_copy):
                merged.append(ne_copy[i])
            if i < len(qq_copy) and i not in matched_qq_indices:
                merged.append(qq_copy[i])
        return self._store.annotate_liked(merged)

    async def search(
        self, query: str, mode: str = "merged"
    ) -> dict[str, list[dict[str, Any]]]:
        kw = (query or "").strip()
        if not kw:
            return {"merged": [], "netease": [], "qqmusic": []}

        if mode == "netease":
            ne = await self.search_netease(kw)
            return {"merged": ne, "netease": ne, "qqmusic": []}
        if mode == "qqmusic":
            qq = await self.search_qqmusic(kw)
            return {"merged": qq, "netease": [], "qqmusic": qq}

        ne, qq = await asyncio.gather(
            self.search_netease(kw, limit=25),
            self.search_qqmusic(kw, limit=25),
        )
        merged = self._pair_cross_platform_matches(ne, qq)
        return {"merged": merged, "netease": ne, "qqmusic": qq}

    # ------------------------------------------------------------------
    # Recommendations (NetEase daily + playlist feed, QQ fallback)
    # ------------------------------------------------------------------
    async def _netease_recommendations(
        self, refresh: bool = False
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        cookie = self._store.get_cookie("netease")
        if not cookie.strip():
            return [], []
        acc = await self.get_netease_account(cookie)
        if not acc.get("loggedIn"):
            return [], []
        daily_data, playlist_data = await asyncio.gather(
            self._netease_json(
                "https://music.163.com/api/v3/discovery/recommend/songs",
                cookie,
                method="POST",
                form={},
            ),
            self._netease_json(
                "https://music.163.com/api/v1/discovery/recommend/resource",
                cookie,
                method="POST",
                form={},
            ),
        )
        daily: list[dict[str, Any]] = []
        raw_songs = None
        if isinstance(daily_data, dict):
            data = daily_data.get("data")
            if isinstance(data, dict):
                raw_songs = data.get("dailySongs")
        if isinstance(raw_songs, list):
            for song in raw_songs:
                mapped = self._map_netease_song(song)
                if mapped:
                    daily.append(mapped)

        def _map_rec(rec: Any, source: bool = False) -> dict[str, Any] | None:
            if not isinstance(rec, dict) or rec.get("id") is None:
                return None
            rid = str(rec["id"])
            item: dict[str, Any] = {
                "id": f"netease:{rid}",
                "kind": "netease",
                "platform": "netease",
                "remoteId": rid,
                "name": str(rec.get("name") or "推荐歌单"),
                "trackCount": int(rec.get("trackCount") or 0),
                "editable": False,
                "isRecommend": True,
            }
            cover = normalize_https_url(rec.get("picUrl"), "300y300")
            if cover:
                item["coverUrl"] = cover
            creator = rec.get("creator") if isinstance(rec.get("creator"), dict) else {}
            if creator.get("nickname"):
                item["description"] = str(creator["nickname"])
            elif source and rec.get("copywriter"):
                item["description"] = str(rec.get("copywriter"))
            return item

        raw_recs = playlist_data.get("recommend") if isinstance(playlist_data, dict) else None
        recommend_items: list[dict[str, Any]] = []
        if isinstance(raw_recs, list):
            for rec in raw_recs:
                item = _map_rec(rec)
                if item:
                    recommend_items.append(item)

        playlists = recommend_items
        if refresh:
            # Refresh pulls a random batch from the larger public personalized feed
            # (combined with today's recommend list) instead of returning the same cards.
            public_data = await self._netease_json(
                "https://music.163.com/api/personalized/playlist?limit=100", cookie
            )
            raw_public = public_data.get("result") if isinstance(public_data, dict) else None
            candidates: list[dict[str, Any]] = []
            seen_ids: set[str] = set()
            for rec in list(raw_recs or []) + list(raw_public or []):
                is_public = rec in (raw_public or [])
                item = _map_rec(rec, is_public)
                if item and item["id"] not in seen_ids:
                    seen_ids.add(item["id"])
                    candidates.append(item)
            if candidates:
                random.shuffle(candidates)
                playlists = candidates[:12]
        return daily, playlists

    async def _netease_fm_batch(
        self, limit: int = 3, exclude: list[str] | None = None
    ) -> list[dict[str, Any]]:
        cookie = self._store.get_cookie("netease")
        if not cookie.strip():
            return []
        seen = set(exclude or [])
        out: list[dict[str, Any]] = []
        max_attempts = max(2, (limit + 2) // 3 + 2)
        for _ in range(max_attempts):
            if len(out) >= limit:
                break
            data = await self._netease_json(
                "https://music.163.com/api/v1/radio/get", cookie, method="POST", form={}
            )
            songs = data.get("data") if isinstance(data, dict) else None
            if not isinstance(songs, list) or not songs:
                break
            added = 0
            for song in songs:
                mapped = self._map_netease_song(song)
                if mapped and mapped["uid"] not in seen:
                    seen.add(mapped["uid"])
                    out.append(mapped)
                    added += 1
            if added == 0:
                break
        return out[:limit]

    async def _qq_fm_batch(
        self, limit: int = 10, exclude: list[str] | None = None
    ) -> list[dict[str, Any]]:
        cookie = self._store.get_cookie("qqmusic")
        if not cookie.strip():
            return []
        a = await self.get_qq_account(cookie)
        if not a.get("loggedIn") and not extract_qq_uin(cookie):
            return []
        seen = set(exclude or [])
        out: list[dict[str, Any]] = []
        max_attempts = max(3, (limit + 1) // 2 + 3)
        for _ in range(max_attempts):
            if len(out) >= limit:
                break
            resp = await self._qq_musicu(
                {
                    "req_0": {
                        "module": "music.radioProxy.MbTrackRadioSvr",
                        "method": "get_radio_track",
                        "param": {},
                    }
                },
                cookie,
            )
            tracks = None
            if isinstance(resp, dict):
                req0 = resp.get("req_0")
                data = req0.get("data") if isinstance(req0, dict) else None
                if isinstance(data, dict):
                    tracks = data.get("tracks")
            added = 0
            if isinstance(tracks, list):
                for song in tracks:
                    mapped = self._map_qq_song(song)
                    if mapped and mapped["uid"] not in seen:
                        seen.add(mapped["uid"])
                        out.append(mapped)
                        added += 1
            if added == 0:
                break
        return out[:limit]

    async def _qq_recommendations(
        self, refresh: bool = False
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        cookie = self._store.get_cookie("qqmusic")
        if not cookie.strip():
            return [], []
        a = await self.get_qq_account(cookie)
        if not a.get("loggedIn") and not extract_qq_uin(cookie):
            return [], []
        daily = await self._qq_fm_batch(20, [])
        playlists: list[dict[str, Any]] = []
        from_value = random.choice((20, 40, 60)) if refresh else 0
        feed = await self._qq_musicu(
            {
                "req_0": {
                    "module": "music.playlist.PlaylistSquare",
                    "method": "GetRecommendFeed",
                    "param": {"From": from_value, "Size": 20},
                }
            },
            cookie,
        )
        raw = None
        if isinstance(feed, dict):
            req0 = feed.get("req_0")
            data = req0.get("data") if isinstance(req0, dict) else None
            if isinstance(data, dict):
                raw = data.get("List")
        if isinstance(raw, list):
            for entry in raw:
                if not isinstance(entry, dict):
                    continue
                pl = entry.get("Playlist")
                basic = pl.get("basic") if isinstance(pl, dict) else None
                if not isinstance(basic, dict):
                    continue
                tid = str(basic.get("tid") or "").strip()
                title = str(basic.get("title") or "").strip()
                if not tid or not title:
                    continue
                cover_obj = basic.get("cover") if isinstance(basic.get("cover"), dict) else {}
                cover = normalize_https_url(
                    cover_obj.get("medium_url")
                    or cover_obj.get("default_url")
                    or cover_obj.get("small_url")
                )
                item = {
                    "id": f"qqmusic:{tid}",
                    "kind": "qqmusic",
                    "platform": "qqmusic",
                    "remoteId": tid,
                    "name": html.unescape(title),
                    "trackCount": int(basic.get("song_cnt") or 0),
                    "editable": False,
                    "isRecommend": True,
                }
                if cover:
                    item["coverUrl"] = cover
                creator = basic.get("creator") if isinstance(basic.get("creator"), dict) else {}
                if creator.get("nick"):
                    item["description"] = str(creator["nick"])
                playlists.append(item)
        return daily, playlists

    async def get_recommendations(
        self, platform: str | None = None, refresh: bool = False
    ) -> dict[str, Any]:
        daily: list[dict[str, Any]] = []
        playlists: list[dict[str, Any]] = []
        roam: list[dict[str, Any]] = []
        source = "none"
        order = [platform] if platform in ("netease", "qqmusic") else ["netease", "qqmusic"]
        for p in order:
            try:
                if p == "netease":
                    d, pl = await self._netease_recommendations(refresh)
                    if d or pl:
                        r = await self._netease_fm_batch(6 if refresh else 3, [])
                        daily, playlists, roam, source = d, pl, r, "netease"
                        break
                else:
                    d, pl = await self._qq_recommendations(refresh)
                    if d or pl:
                        r = d[:3]
                        daily, playlists, roam, source = d, pl, r, "qqmusic"
                        break
            except Exception:
                continue
        self._store.annotate_liked(daily)
        return {"source": source, "daily": daily, "playlists": playlists, "roam": roam}

    async def get_roam_tracks(
        self, platform: str = "netease", exclude: list[str] | None = None, limit: int = 9
    ) -> list[dict[str, Any]]:
        try:
            count = max(1, min(int(limit or 9), 30))
        except Exception:
            count = 9
        try:
            if platform == "qqmusic":
                tracks = await self._qq_fm_batch(count, exclude)
            else:
                tracks = await self._netease_fm_batch(count, exclude)
        except Exception:
            tracks = []
        self._store.annotate_liked(tracks)
        return tracks

    async def _fetch_platform_stream(
        self, platform: str, track_id: str
    ) -> dict[str, Any]:
        if platform == "qqmusic":
            return await self.get_qq_stream(track_id)
        return await self.get_netease_stream(track_id)

    async def get_alternative_candidates(
        self, track: dict[str, Any]
    ) -> list[dict[str, Any]]:
        title = str(track.get("title") or "").strip()
        artists = track.get("artists") or []
        primary_artist = str(artists[0]).strip() if artists else ""
        query = f"{title} {primary_artist}".strip()
        if not query:
            return []

        ne_list, qq_list = await asyncio.gather(
            self.search_netease(query, limit=12),
            self.search_qqmusic(query, limit=12),
        )
        all_items: list[tuple[float, dict[str, Any]]] = []
        src_uid = str(track.get("uid") or f"{track.get('platform')}:{track.get('id')}")
        for cand in ne_list + qq_list:
            if cand.get("uid") == src_uid:
                continue
            sc = score_cross_platform_candidate(track, cand)
            if sc < 0:
                # Still include looser same-title results at lower rank for manual picker
                if _normalize_compare_text(title) and (
                    _normalize_compare_text(title)
                    in _normalize_compare_text(cand.get("title", ""))
                ):
                    sc = 15.0
                else:
                    continue
            all_items.append((sc, cand))

        all_items.sort(key=lambda pair: pair[0], reverse=True)
        deduped: list[dict[str, Any]] = []
        seen: set[str] = set()
        for _, item in all_items:
            uid = item["uid"]
            if uid not in seen:
                seen.add(uid)
                deduped.append(item)
            if len(deduped) >= 14:
                break
        return self._store.annotate_liked(deduped)

    async def resolve_playback(self, track: dict[str, Any]) -> dict[str, Any]:
        clean_track = sanitize_track(track)
        src_uid = clean_track["uid"]
        src_platform = clean_track["platform"]
        src_id = clean_track["id"]

        # 1. Manual override priority
        override = self._store.get_manual_override(src_uid)
        if override:
            ov_plat = override["platform"]
            ov_id = override["id"]
            ov_stream = await self._fetch_platform_stream(ov_plat, ov_id)
            if ov_stream.get("url"):
                return {
                    "url": self.wrap_proxy_audio_url(ov_stream["url"], ov_plat),
                    "actualPlatform": ov_plat,
                    "actualTrackId": ov_id,
                    "isFallback": ov_plat != src_platform or ov_id != src_id,
                    "fallbackReason": "manual_override",
                    "qualityLabel": ov_stream.get("qualityLabel", "HQ"),
                    "isPreview30s": bool(ov_stream.get("isPreview30s", False)),
                    "matchedTrackTitle": override.get("title"),
                    "matchedArtists": override.get("artists"),
                }

        # 2. Primary platform stream
        primary_stream = await self._fetch_platform_stream(src_platform, src_id)
        primary_url = str(primary_stream.get("url") or "")
        primary_preview = bool(primary_stream.get("isPreview30s", False))

        if primary_url and not primary_preview:
            return {
                "url": self.wrap_proxy_audio_url(primary_url, src_platform),
                "actualPlatform": src_platform,
                "actualTrackId": src_id,
                "isFallback": False,
                "qualityLabel": primary_stream.get("qualityLabel", "HQ"),
                "isPreview30s": False,
            }

        # 3. Triple-check automatic cross-source fallback
        fallback_reason = (
            "vip_preview_30s" if (primary_url and primary_preview) else "grey_copyright"
        )
        other_platform = "qqmusic" if src_platform == "netease" else "netease"

        candidates: list[dict[str, Any]] = []
        matched_alt = track.get("matchedAlt")
        if (
            isinstance(matched_alt, dict)
            and matched_alt.get("platform") == other_platform
            and matched_alt.get("id")
        ):
            candidates.append(
                {
                    "uid": f"{other_platform}:{matched_alt['id']}",
                    "platform": other_platform,
                    "id": str(matched_alt["id"]),
                    "title": clean_track["title"],
                    "artists": clean_track["artists"],
                    "durationMs": clean_track["durationMs"],
                    "playable": True,
                }
            )

        primary_artist = clean_track["artists"][0] if clean_track["artists"] else ""
        search_q = f"{clean_track['title']} {primary_artist}".strip()
        raw_other = (
            await self.search_qqmusic(search_q, limit=12)
            if other_platform == "qqmusic"
            else await self.search_netease(search_q, limit=12)
        )

        scored: list[tuple[float, dict[str, Any]]] = []
        for item in raw_other:
            sc = score_cross_platform_candidate(clean_track, item)
            if sc >= 60.0:
                scored.append((sc, item))
        scored.sort(key=lambda pair: pair[0], reverse=True)
        for _, item in scored[:3]:
            if not any(c["id"] == item["id"] for c in candidates):
                candidates.append(item)

        best_alt_preview: tuple[dict[str, Any], dict[str, Any]] | None = None
        for cand in candidates[:4]:
            alt_stream = await self._fetch_platform_stream(other_platform, cand["id"])
            alt_url = str(alt_stream.get("url") or "")
            if not alt_url:
                continue
            if not alt_stream.get("isPreview30s"):
                return {
                    "url": self.wrap_proxy_audio_url(alt_url, other_platform),
                    "actualPlatform": other_platform,
                    "actualTrackId": cand["id"],
                    "isFallback": True,
                    "fallbackReason": fallback_reason,
                    "qualityLabel": alt_stream.get("qualityLabel", "HQ"),
                    "isPreview30s": False,
                    "matchedTrackTitle": cand.get("title"),
                    "matchedArtists": cand.get("artists"),
                }
            if best_alt_preview is None:
                best_alt_preview = (cand, alt_stream)

        # If neither source has full stream, return 30s preview if available
        if primary_url:
            return {
                "url": self.wrap_proxy_audio_url(primary_url, src_platform),
                "actualPlatform": src_platform,
                "actualTrackId": src_id,
                "isFallback": False,
                "qualityLabel": primary_stream.get("qualityLabel", "30s试听"),
                "isPreview30s": True,
            }

        if best_alt_preview is not None:
            cand, alt_stream = best_alt_preview
            return {
                "url": self.wrap_proxy_audio_url(alt_stream["url"], other_platform),
                "actualPlatform": other_platform,
                "actualTrackId": cand["id"],
                "isFallback": True,
                "fallbackReason": fallback_reason,
                "qualityLabel": alt_stream.get("qualityLabel", "30s试听"),
                "isPreview30s": True,
                "matchedTrackTitle": cand.get("title"),
                "matchedArtists": cand.get("artists"),
            }

        return {
            "url": "",
            "actualPlatform": src_platform,
            "actualTrackId": src_id,
            "isFallback": False,
            "qualityLabel": "无音源",
            "error": "双平台当前均无可用音频流（需登录会员账号或暂无版权）",
        }

    async def get_lyrics(self, track: dict[str, Any]) -> dict[str, Any]:
        clean_track = sanitize_track(track)
        override = self._store.get_manual_override(clean_track["uid"])
        active_track = override if override else clean_track
        plat = active_track["platform"]
        tid = active_track["id"]

        raw_primary = (
            await self.get_qq_raw_lyrics(tid)
            if plat == "qqmusic"
            else await self.get_netease_raw_lyrics(tid)
        )
        primary_payload = build_lyric_payload(
            platform=plat,
            lrc=raw_primary.get("lrc", ""),
            tlyric=raw_primary.get("tlyric", ""),
            yrc=raw_primary.get("yrc", ""),
            qrc=raw_primary.get("qrc", ""),
            borrowed_from_other=False,
        )

        has_lines = len(primary_payload["lines"]) > 0
        has_word = bool(primary_payload["hasWordTiming"])
        has_trans = any(l.get("translation") for l in primary_payload["lines"])

        if has_lines and has_word and has_trans:
            return primary_payload

        # Cross-source lyrics complementation
        other_plat = "qqmusic" if plat == "netease" else "netease"
        other_id = ""
        matched_alt = track.get("matchedAlt")
        if (
            isinstance(matched_alt, dict)
            and matched_alt.get("platform") == other_plat
            and matched_alt.get("id")
        ):
            other_id = str(matched_alt["id"])
        else:
            artist0 = clean_track["artists"][0] if clean_track["artists"] else ""
            q = f"{clean_track['title']} {artist0}".strip()
            other_list = (
                await self.search_qqmusic(q, limit=6)
                if other_plat == "qqmusic"
                else await self.search_netease(q, limit=6)
            )
            best_sc = 59.9
            for cand in other_list:
                sc = score_cross_platform_candidate(clean_track, cand)
                if sc > best_sc:
                    best_sc = sc
                    other_id = cand["id"]

        if not other_id:
            return primary_payload

        raw_other = (
            await self.get_qq_raw_lyrics(other_id)
            if other_plat == "qqmusic"
            else await self.get_netease_raw_lyrics(other_id)
        )
        if not any(raw_other.values()):
            return primary_payload

        other_payload = build_lyric_payload(
            platform=other_plat,
            lrc=raw_other.get("lrc", ""),
            tlyric=raw_other.get("tlyric", ""),
            yrc=raw_other.get("yrc", ""),
            qrc=raw_other.get("qrc", ""),
            borrowed_from_other=True,
        )
        if not other_payload["lines"]:
            return primary_payload

        # Case A: Primary had no lyrics at all -> borrow other completely
        if not has_lines:
            return other_payload

        # Case B: Primary lacked real word-by-word timing, other has it -> adopt other's word timing
        if not has_word and other_payload["hasWordTiming"]:
            if not any(l.get("translation") for l in other_payload["lines"]) and raw_primary.get("tlyric"):
                _align_translations(
                    other_payload["lines"],
                    _parse_standard_lrc(raw_primary["tlyric"]),
                )
            other_payload["borrowedFromOther"] = True
            return other_payload

        # Case C: Primary lacked translation, other has translation -> merge translations
        if not has_trans and raw_other.get("tlyric"):
            added = _align_translations(
                primary_payload["lines"],
                _parse_standard_lrc(raw_other["tlyric"]),
            )
            if added > 0:
                primary_payload["borrowedFromOther"] = True

        return primary_payload

    # ------------------------------------------------------------------
    # Unified Playlists & Likes Operations
    # ------------------------------------------------------------------
    async def get_playlists(self) -> list[dict[str, Any]]:
        mixed_list = self._store.get_mixed_playlists()
        ne_pls, qq_pls = await asyncio.gather(
            self.get_netease_user_playlists(),
            self.get_qq_user_playlists(),
        )
        return [*mixed_list, *ne_pls, *qq_pls]

    async def get_playlist_detail(self, playlist_id: str) -> dict[str, Any]:
        pid = (playlist_id or "").strip()
        if pid in ("liked:merged", "liked_merged"):
            ne_pls, qq_pls = await asyncio.gather(
                self.get_netease_user_playlists(),
                self.get_qq_user_playlists(),
            )
            fav_tasks = []
            ne_fav = next((p for p in ne_pls if p.get("isFavoriteList") and p.get("remoteId")), None)
            qq_fav = next((p for p in qq_pls if p.get("isFavoriteList") and p.get("remoteId")), None)
            if ne_fav:
                fav_tasks.append(self.get_netease_playlist_detail(str(ne_fav["remoteId"])))
            if qq_fav:
                fav_tasks.append(self.get_qq_playlist_detail(str(qq_fav["remoteId"])))

            merged_tracks: list[dict[str, Any]] = []
            seen_uids: set[str] = set()
            for t in self._store.get_liked_tracks():
                uid = str(t.get("uid") or "")
                if uid and uid not in seen_uids:
                    seen_uids.add(uid)
                    merged_tracks.append({**t, "liked": True})

            if fav_tasks:
                results = await asyncio.gather(*fav_tasks, return_exceptions=True)
                hidden = self._store.hidden_favorites()
                for res in results:
                    if isinstance(res, tuple) and len(res) == 2 and isinstance(res[1], list):
                        for t in res[1]:
                            uid = str(t.get("uid") or "")
                            if uid and uid not in hidden and uid not in seen_uids:
                                seen_uids.add(uid)
                                merged_tracks.append({**t, "liked": True})

            return {
                "playlist": {
                    "id": "liked:merged",
                    "kind": "liked_merged",
                    "name": "我喜欢",
                    "description": "网易云音乐与 QQ 音乐红心曲目合集",
                    "coverUrl": merged_tracks[0].get("coverUrl", "") if merged_tracks else "",
                    "trackCount": len(merged_tracks),
                    "isFavoriteList": True,
                    "editable": False,
                },
                "tracks": merged_tracks,
            }

        if pid.startswith("mixed:"):
            found = self._store.get_mixed_playlist_detail(pid)
            if found:
                summary, tracks = found
                return {"playlist": summary, "tracks": tracks}

        if pid.startswith("netease:"):
            remote_id = pid.split(":", 1)[1]
            meta, tracks = await self.get_netease_playlist_detail(remote_id)
            return {"playlist": meta, "tracks": tracks}

        if pid.startswith("qqmusic:"):
            remote_id = pid.split(":", 1)[1]
            meta, tracks = await self.get_qq_playlist_detail(remote_id)
            return {"playlist": meta, "tracks": tracks}

        return {
            "playlist": {
                "id": pid,
                "kind": "mixed",
                "name": "未找到歌单",
                "trackCount": 0,
            },
            "tracks": [],
        }

    async def rename_playlist(self, playlist_id: str, new_name: str) -> None:
        pid = (playlist_id or "").strip()
        clean_name = (new_name or "").strip()
        if not clean_name:
            raise ValueError("歌单名称不能为空")
        if pid.startswith("mixed:"):
            ok = self._store.rename_mixed_playlist(pid, clean_name)
        elif pid.startswith("netease:"):
            ok = await self.rename_netease_playlist(pid.split(":", 1)[1], clean_name)
        else:
            raise ValueError("该歌单不支持重命名")
        if not ok:
            raise ValueError("歌单重命名失败")

    async def delete_playlist(self, playlist_id: str) -> None:
        pid = (playlist_id or "").strip()
        if pid.startswith("mixed:"):
            ok = self._store.delete_mixed_playlist(pid)
        elif pid.startswith("netease:"):
            ok = await self.delete_netease_playlist(pid.split(":", 1)[1])
        else:
            raise ValueError("该歌单不支持删除")
        if not ok:
            raise ValueError("歌单删除失败")

    async def add_track_to_playlist(
        self, playlist_id: str, track: dict[str, Any]
    ) -> dict[str, Any]:
        pid = (playlist_id or "").strip()
        cleaned = sanitize_track(track)

        if pid in ("liked:merged", "liked_merged"):
            res = await self.toggle_like(cleaned, True)
            return {
                "syncedRemote": res["syncedRemote"],
                "savedLocalMix": True,
                "message": res["message"],
            }

        if pid.startswith("mixed:"):
            ok = self._store.add_track_to_mixed(pid, cleaned)
            return {
                "syncedRemote": False,
                "savedLocalMix": ok,
                "message": "已收入本地跨源混合歌单" if ok else "未找到目标混合歌单",
            }

        if pid.startswith("netease:"):
            remote_id = pid.split(":", 1)[1]
            if cleaned["platform"] == "netease":
                synced = await self.manipulate_netease_playlist(
                    remote_id, "add", cleaned["id"]
                )
                if synced:
                    self._store.remove_hybrid_extra(pid, cleaned["uid"])
                    return {
                        "syncedRemote": True,
                        "savedLocalMix": False,
                        "message": "已同步写入网易云远端歌单",
                    }
            saved = self._store.add_hybrid_extra(pid, cleaned)
            return {
                "syncedRemote": False,
                "savedLocalMix": saved,
                "message": "异源曲目已挂载至该歌单本地混合层",
            }

        if pid.startswith("qqmusic:"):
            remote_id = pid.split(":", 1)[1]
            if cleaned["platform"] == "qqmusic":
                synced = await self.manipulate_qq_playlist(
                    remote_id, "add", cleaned["id"]
                )
                if synced:
                    self._store.remove_hybrid_extra(pid, cleaned["uid"])
                    return {
                        "syncedRemote": True,
                        "savedLocalMix": False,
                        "message": "已同步写入 QQ音乐远端歌单",
                    }
            saved = self._store.add_hybrid_extra(pid, cleaned)
            return {
                "syncedRemote": False,
                "savedLocalMix": saved,
                "message": "异源曲目已挂载至该歌单本地混合层",
            }

        return {
            "syncedRemote": False,
            "savedLocalMix": False,
            "message": "不支持的目标歌单类型",
        }

    async def remove_track_from_playlist(
        self, playlist_id: str, track: dict[str, Any]
    ) -> dict[str, Any]:
        pid = (playlist_id or "").strip()
        cleaned = sanitize_track(track)
        uid = cleaned["uid"]

        if pid in ("liked:merged", "liked_merged"):
            res = await self.toggle_like(cleaned, False)
            return {"syncedRemote": res["syncedRemote"], "message": res["message"]}

        if pid.startswith("mixed:"):
            removed = self._store.remove_track_from_mixed(pid, uid)
            return {
                "syncedRemote": False,
                "message": "已从混合歌单移除" if removed else "曲目不在该混合歌单中",
            }

        removed_extra = self._store.remove_hybrid_extra(pid, uid)

        # A legacy duplicate can exist in both the hybrid layer and the remote
        # list. Removing the local copy must also delete the remote track in a
        # single operation, otherwise it reappears on the next refresh.
        if pid.startswith("netease:") and cleaned["platform"] == "netease":
            synced = await self.manipulate_netease_playlist(
                pid.split(":", 1)[1], "del", cleaned["id"]
            )
            if removed_extra:
                return {
                    "syncedRemote": synced,
                    "message": "已从网易云远端歌单及本地跨源挂载层移除"
                    if synced
                    else "已从本地跨源挂载层移除，但网易云远端移除失败，请确认登录权限",
                }
            return {
                "syncedRemote": synced,
                "message": "已从网易云远端歌单移除" if synced else "远端移除失败，请确认登录权限",
            }

        if pid.startswith("qqmusic:") and cleaned["platform"] == "qqmusic":
            synced = await self.manipulate_qq_playlist(
                pid.split(":", 1)[1], "del", cleaned["id"]
            )
            if removed_extra:
                return {
                    "syncedRemote": synced,
                    "message": "已从 QQ音乐远端歌单及本地跨源挂载层移除"
                    if synced
                    else "已从本地跨源挂载层移除，但 QQ音乐远端移除失败，请确认登录权限",
                }
            return {
                "syncedRemote": synced,
                "message": "已从 QQ音乐远端歌单移除" if synced else "远端移除失败，请确认登录权限",
            }

        if removed_extra:
            return {"syncedRemote": False, "message": "已从本地跨源挂载层移除"}

        return {"syncedRemote": False, "message": "无法移除该曲目"}

    async def toggle_like(
        self, track: dict[str, Any], liked: bool
    ) -> dict[str, Any]:
        cleaned = sanitize_track(track)

        synced_remote = False
        if cleaned["platform"] == "netease":
            synced_remote = await self.like_netease_track(cleaned["id"], liked)
        elif cleaned["platform"] == "qqmusic":
            synced_remote = await self.like_qq_track(cleaned["id"], liked)

        liked_uids = self._store.set_liked(cleaned, liked, hide_remote=not synced_remote)
        action_word = "已添加到我喜欢" if liked else "已取消喜欢"
        if synced_remote:
            msg = f"{action_word}（已同步远端账号）"
        else:
            msg = f"{action_word}（已保存在本地）"

        return {
            "syncedRemote": synced_remote,
            "likedUids": liked_uids,
            "message": msg,
        }


dual_engine = DualSourceEngine()
