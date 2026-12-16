import json
import shutil
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

_TEMP_ROOT = Path(__file__).resolve().parent.parent


class isolated_temp_dir:
    """Create an isolated temporary home inside the writable workspace.

    ``tempfile.mkdtemp`` creates directories with restrictive permissions that
    some Windows sandboxes reject for nested writes, so create the directory
    normally and remove it explicitly.
    """

    def __init__(self):
        self.name = str(_TEMP_ROOT / f".nocturne-test-{uuid.uuid4().hex[:12]}")
        Path(self.name).mkdir()

    def __enter__(self):
        return self.name

    def __exit__(self, *exc_info):
        self.cleanup()

    def cleanup(self):
        shutil.rmtree(self.name, ignore_errors=True)


# The desktop modules create their singleton store at import time.
with isolated_temp_dir() as home, patch.object(Path, "home", return_value=Path(home)):
    from desktop.providers import DualSourceEngine, VaultStore


class DesktopTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = isolated_temp_dir()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "vault.json"
        self.store = VaultStore(self.path)
        self.engine = DualSourceEngine(self.store)
        self.song = dict(uid="netease:1", platform="netease", id="1", coverUrl="a")

    def test_corrupt_without_backup(self):
        self.path.write_bytes(b'{"broken":')
        with self.assertRaises(ValueError):
            VaultStore(self.path)
        self.assertEqual(self.path.read_bytes(), b'{"broken":')

    def test_restore_library(self):
        self.store.set_cookie("netease", "private")
        self.store.set_liked(self.song, True)
        self.store.set_cookie("netease", "")
        self.assertNotIn("private", self.path.with_suffix(".json.bak").read_text())
        self.path.write_bytes(b"broken")
        self.assertEqual(VaultStore(self.path).get_liked_uids(), ["netease:1"])
        self.assertEqual(next(self.path.parent.glob("*.corrupt.*")).read_bytes(), b"broken")

    def test_both_files_invalid(self):
        backup = self.path.with_suffix(".json.bak")
        backup.write_bytes(b'{"liked_tracks":42}')
        self.path.write_bytes(b"\xff")
        with self.assertRaises(ValueError):
            VaultStore(self.path)
        self.assertEqual(self.path.read_bytes(), b"\xff")
        self.assertEqual(backup.read_bytes(), b'{"liked_tracks":42}')

    def test_missing_main_restores_valid_backup(self):
        backup = self.path.with_suffix(".json.bak")
        backup.write_text(
            json.dumps({"liked_tracks": [dict(self.song, liked=True)]}),
            encoding="utf-8",
        )
        self.path.unlink()
        restored = VaultStore(self.path)
        self.assertEqual(restored.get_liked_uids(), ["netease:1"])
        self.assertTrue(self.path.is_file())
        self.assertEqual(restored.path.with_suffix(".json.bak"), backup)

    def test_missing_main_keeps_invalid_backup(self):
        backup = self.path.with_suffix(".json.bak")
        bad_backup = b'{"liked_tracks":42}'
        backup.write_bytes(bad_backup)
        self.path.unlink()
        with self.assertRaises(ValueError):
            VaultStore(self.path)
        self.assertFalse(self.path.exists())
        self.assertEqual(backup.read_bytes(), bad_backup)

    def test_cover(self):
        pid = self.store.create_mixed_playlist("test")["id"]
        self.store.add_track_to_mixed(pid, self.song)
        self.store.add_track_to_mixed(pid, dict(self.song, uid="netease:2", id="2", coverUrl="b"))
        self.store.remove_track_from_mixed(pid, "netease:1")
        self.assertEqual(self.store.get_mixed_playlists()[0]["coverUrl"], "b")
        self.store.remove_track_from_mixed(pid, "netease:2")
        self.assertNotIn("coverUrl", self.store.get_mixed_playlists()[0])

    def test_cover_preserved_for_unrelated_track_and_custom_cover(self):
        pid = self.store.create_mixed_playlist("test")["id"]
        self.store.add_track_to_mixed(pid, self.song)
        self.store.add_track_to_mixed(pid, dict(self.song, uid="netease:2", id="2", coverUrl="b"))
        self.store.add_track_to_mixed(pid, dict(self.song, uid="netease:3", id="3", coverUrl="c"))

        # Removing a track whose cover is not the playlist cover keeps the cover.
        self.store.remove_track_from_mixed(pid, "netease:2")
        self.assertEqual(self.store.get_mixed_playlists()[0]["coverUrl"], "a")

        # A user/custom cover is not derived from any track and must survive removal.
        raw = next(
            pl for pl in self.store._data["mixed_playlists"] if pl["id"] == pid
        )
        raw["coverUrl"] = "custom-cover"
        self.store.remove_track_from_mixed(pid, "netease:1")
        self.assertEqual(self.store.get_mixed_playlists()[0]["coverUrl"], "custom-cover")

        # The cover is cleared once the playlist becomes empty.
        self.store.remove_track_from_mixed(pid, "netease:3")
        self.assertNotIn("coverUrl", self.store.get_mixed_playlists()[0])

    async def test_retry_and_legacy_duplicates(self):
        e = self.engine
        for platform, name in [("netease", "netease"), ("qqmusic", "qq")]:
            pid = platform + ":42"
            song = dict(self.song, platform=platform, uid=platform + ":1")
            setattr(e, f"manipulate_{name}_playlist", AsyncMock(side_effect=[False, True]))
            await e.add_track_to_playlist(pid, song)
            self.assertEqual(len(self.store.get_hybrid_extras(pid)), 1)
            e._netease_json = AsyncMock(return_value={"playlist": {"tracks": [song]}})
            e._client = Mock(return_value=AsyncMock())
            e._client().get.return_value = Mock(text=json.dumps({"cdlist": [{"songlist": [song]}]}))
            mapper = Mock(return_value=dict(song, title="remote"))
            setattr(e, f"_map_{name}_song", mapper)
            detail = await e.get_playlist_detail(pid)
            self.assertEqual(detail["playlist"]["trackCount"], 1)
            self.assertEqual([t["title"] for t in detail["tracks"]], ["remote"])
            await e.add_track_to_playlist(pid, song)
            self.assertFalse(self.store.get_hybrid_extras(pid))

    async def test_qq_success(self):
        self.store.set_cookie("qqmusic", "uin=123; skey=test")
        e = self.engine
        e._client = Mock(return_value=AsyncMock())
        for code in [0, "0"]:
            e._client().post.return_value = Mock(text=json.dumps({"code": code}))
            self.assertTrue(await e.like_qq_track("abc", True))
            self.assertTrue(await e.manipulate_qq_playlist("1", "add", "abc"))
        for code in [False, True, 1, 0.0, None, "false", ""]:
            e._client().post.return_value = Mock(text=json.dumps({"code": code}))
            self.assertFalse(await e.like_qq_track("abc", True), code)
            self.assertFalse(await e.manipulate_qq_playlist("1", "add", "abc"), code)

    async def test_delete_legacy_duplicate_removes_remote_too(self):
        e = self.engine
        for platform, name in [("netease", "netease"), ("qqmusic", "qq")]:
            pid = platform + ":42"
            song = dict(self.song, platform=platform, uid=platform + ":1")
            self.store.add_hybrid_extra(pid, song)
            remote = AsyncMock(return_value=True)
            setattr(e, f"manipulate_{name}_playlist", remote)
            result = await e.remove_track_from_playlist(pid, song)
            self.assertTrue(result["syncedRemote"])
            remote.assert_awaited_once_with("42", "del", "1")
            self.assertFalse(self.store.get_hybrid_extras(pid))

    async def test_reconcile_duplicate_extras_after_successful_detail(self):
        e = self.engine
        pid = "netease:42"
        duplicate = dict(self.song, uid="netease:1", id="1")
        local_only = dict(self.song, uid="netease:99", id="99", title="local-only")
        self.store.add_hybrid_extra(pid, duplicate)
        self.store.add_hybrid_extra(pid, local_only)
        remote_song = {
            "id": 1,
            "name": "remote",
            "ar": [{"name": "artist"}],
            "al": {"name": "album"},
        }
        e._netease_json = AsyncMock(
            return_value={
                "playlist": {
                    "id": 42,
                    "name": "remote-list",
                    "trackCount": 1,
                    "tracks": [remote_song],
                }
            }
        )

        _meta, tracks = await e.get_netease_playlist_detail("42")
        self.assertEqual(
            [t["uid"] for t in tracks], ["netease:99", "netease:1"]
        )
        self.assertEqual(
            [t["uid"] for t in self.store.get_hybrid_extras(pid)], ["netease:99"]
        )

        self.store.set_cookie("netease", "MUSIC_U=test")
        e.get_netease_account = AsyncMock(return_value={"loggedIn": True, "userId": "u"})
        e._netease_json = AsyncMock(
            return_value={
                "playlist": [{"id": 42, "name": "remote-list", "trackCount": 1}]
            }
        )
        playlists = await e.get_netease_user_playlists()
        self.assertEqual(playlists[0]["trackCount"], 2)

        e.manipulate_netease_playlist = AsyncMock(return_value=True)
        result = await e.remove_track_from_playlist(pid, tracks[1])
        self.assertTrue(result["syncedRemote"])
        e.manipulate_netease_playlist.assert_awaited_once_with("42", "del", "1")

    async def test_reconcile_skips_failed_fetch(self):
        e = self.engine
        pid = "netease:42"
        self.store.add_hybrid_extra(pid, dict(self.song, uid="netease:1"))
        self.store.add_hybrid_extra(pid, dict(self.song, uid="netease:99"))
        e._netease_json = AsyncMock(return_value=None)
        await e.get_netease_playlist_detail("42")
        self.assertEqual(
            [t["uid"] for t in self.store.get_hybrid_extras(pid)],
            ["netease:99", "netease:1"],
        )

    async def test_qq_reconcile_and_failed_fetch_keep_local_only(self):
        e = self.engine
        pid = "qqmusic:42"
        self.store.add_hybrid_extra(pid, dict(self.song, platform="qqmusic", uid="qqmusic:1", id="1"))
        self.store.add_hybrid_extra(pid, dict(self.song, platform="qqmusic", uid="qqmusic:99", id="99"))
        e._client = Mock(return_value=AsyncMock())
        e._client().get.return_value = Mock(
            text=json.dumps(
                {
                    "cdlist": [
                        {
                            "dissname": "qq-list",
                            "songlist": [{"mid": "1", "title": "remote"}],
                        }
                    ]
                }
            )
        )
        await e.get_qq_playlist_detail("42")
        self.assertEqual(
            [t["uid"] for t in self.store.get_hybrid_extras(pid)], ["qqmusic:99"]
        )

        self.store.add_hybrid_extra(
            pid, dict(self.song, platform="qqmusic", uid="qqmusic:1", id="1")
        )
        e._client().get.return_value = Mock(text="not-json")
        await e.get_qq_playlist_detail("42")
        self.assertEqual(
            [t["uid"] for t in self.store.get_hybrid_extras(pid)],
            ["qqmusic:1", "qqmusic:99"],
        )

    async def test_unlike_offline(self):
        e = self.engine
        e.get_netease_user_playlists = AsyncMock(return_value=[dict(remoteId="1", isFavoriteList=True)])
        e.get_qq_user_playlists = AsyncMock(return_value=[])
        e.get_netease_playlist_detail = AsyncMock(return_value=({}, [self.song]))
        e.like_netease_track = AsyncMock(return_value=False)
        await e.toggle_like(self.song, False)
        e._store = VaultStore(self.path)
        self.assertEqual((await e.get_playlist_detail("liked:merged"))["tracks"], [])
        await e.toggle_like(self.song, True)
        self.assertFalse(e._store.hidden_favorites())
        self.assertEqual(len((await e.get_playlist_detail("liked:merged"))["tracks"]), 1)

    async def test_errors(self):
        for pid in ["mixed:missing", "netease:1", "qqmusic:1"]:
            with self.assertRaises(ValueError):
                await self.engine.rename_playlist(pid, "test")
            with self.assertRaises(ValueError):
                await self.engine.delete_playlist(pid)
