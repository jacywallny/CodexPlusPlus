import json
import os
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import jacy_cache_prune as cache


DAY = cache.DAY
NOW = 100 * DAY
RELEASES = {(2, 9, n): (n + 20) * DAY for n in (19, 20, 26, 27)}
CURRENT = (2, 9, 27)
CORE = Path("debug/build/codex-plus-core")


def unit(i, days=70, v=20, size=1):
    path = CORE / f"{i:016x}" if v else Path(f"debug/incremental/codex_plus_core-{i:013d}")
    return cache.Unit(path, NOW - days * DAY, size, 1, "fixture", (2, 9, v) if v else None)


class Retention(unittest.TestCase):
    def test_keeps_two_releases_and_checked_out_version(self):
        items = [unit(v, v=v) for v in (18, 19, 20, 26, 27)]
        self.assertEqual(cache.choose(items, RELEASES, CURRENT, NOW), items[1:3])
        self.assertEqual(cache.choose(items, RELEASES, (2, 9, 20), NOW), [items[1]])
        self.assertFalse(cache.choose(items, {}, CURRENT, NOW))

    def test_keeps_recent_builds_and_obeys_size_limit(self):
        releases = {v: (v[2] + 60) * DAY for v in RELEASES}
        self.assertEqual(cache.choose([unit(1, 13), unit(2, 14), unit(3, 30, size=5),
                                       unit(4, 40, size=4)], releases, CURRENT, NOW, 8), [unit(4, 40, size=4)])

    def test_incremental_keeps_two_newest_per_target_and_respects_release_time(self):
        items = [unit(i, 65 + i, None) for i in range(5)]
        self.assertEqual(cache.choose(items, RELEASES, CURRENT, NOW), items[:1:-1])
        self.assertEqual(cache.choose([*items, unit(9, 25, None)], RELEASES, CURRENT, NOW),
                         items[:0:-1])
        self.assertFalse(cache.choose(items, dict(list(RELEASES.items())[-2:]), CURRENT, NOW))

    def test_automatic_scope_excludes_every_other_tree(self):
        for path in ["release", "fast-release", "debug", "debug/build", "../debug", "release/incremental",
                     "debug/build/other/0123456789abcdef", "debug/build/codex-plus-core/../../outside",
                     "debug/incremental/jacy-tested-rust.json", "debug/incremental/../../target"]:
            self.assertFalse(cache.eligible_path(Path(path)), path)

    @unittest.skipUnless(os.name == "nt", "Windows process inventory")
    def test_busy_process_blocks_work(self):
        with patch.object(cache.subprocess, "check_output", return_value=b'"System","4"\n"cargo.exe","42"\n'):
            with self.assertRaises(cache.Busy):
                cache.idle()


class Sandbox(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.target = Path(root.name).resolve()
        self.rel = unit(1).rel
        self.out = self.target / self.rel / "out"
        self.out.mkdir(parents=True)
        (self.out / "cache.d").write_text("# env-dep:CARGO_PKG_VERSION=2.9.20+2\n")
        (self.out / "item.rlib").write_bytes(b"test")
        (self.target / "debug/incremental").mkdir()
        for lock in (".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"):
            (self.target / "debug" / lock).touch()
        self.other = self.target / "release"
        self.other.mkdir()
        self.keep = self.other / "keep"
        os.link(self.out / "item.rlib", self.keep)
        self.units = list(cache.debug_units(self.target))

    def test_only_explicit_dependency_version_qualifies(self):
        self.assertEqual(self.units[0].pkg_version, (2, 9, 20))
        for text in ("version=2.9.20", "# env-dep:CARGO_PKG_VERSION=2.9.26\n# env-dep:CARGO_PKG_VERSION=2.9.27"):
            (self.out / "cache.d").write_text(text)
            self.assertIsNone(cache.dep_version(self.out.parent))

    def test_changed_candidate_stops_before_any_rename(self):
        (self.out / "item.rlib").write_bytes(b"changed")
        with self.assertRaises(cache.Busy):
            cache.retire(self.target, self.units)
        self.assertTrue(self.out.is_dir())

    def test_moved_checkouts_and_reparse_points_are_refused(self):
        with patch.dict(os.environ, COMPUTERNAME="OTHER"):
            with self.assertRaises(RuntimeError):
                cache.check_host()
        link = SimpleNamespace(st_mode=cache.stat.S_IFDIR, st_file_attributes=0x400)
        with patch.object(Path, "lstat", return_value=link):
            with self.assertRaises(ValueError):
                cache.ordinary(self.out)

    @unittest.skipUnless(os.name == "nt", "Windows file locks")
    def test_active_build_and_locked_target_do_not_move_files(self):
        with patch.object(cache, "idle", side_effect=cache.Busy("build")):
            with self.assertRaises(cache.Busy):
                cache.retire(self.target, self.units)
        with patch.object(cache, "idle"), cache.debug_locks(self.target):
            with self.assertRaises(cache.Busy):
                cache.retire(self.target, self.units)
        self.assertTrue(self.out.exists())

    @unittest.skipUnless(os.name == "nt", "Windows file locks")
    def test_remove_only_the_approved_unit_preserving_external_hardlinks(self):
        with patch.object(cache, "idle"):
            cache.retire(self.target, self.units)
        self.assertFalse(self.out.exists())
        self.assertEqual(self.keep.read_bytes(), b"test")
        self.assertFalse(list(self.target.glob(".retired-*")))

    @unittest.skipUnless(os.name == "nt", "Windows file locks")
    def test_scheduled_flow_uses_release_metadata_and_preserves_unknown_and_current_units(self):
        root = self.target
        pkg = root / "repo/apps/codex-plus-manager/package.json"
        pkg.parent.mkdir(parents=True)
        pkg.write_text('{"version":"2.9.27+1"}')
        for n in [20, 26, 27]:
            tag = f"v2.9.{n}.1"
            info = root / "release" / tag / "build-info.json"
            info.parent.mkdir()
            info.write_text(json.dumps(dict(repository="jacywallny/CodexPlusPlus",
                releaseTag=tag, version=f"2.9.{n}+1")))
            os.utime(info, (RELEASES[2, 9, n],) * 2)
        for n in [26, 27, 28]:
            out = root / unit(n).rel / "out"
            out.mkdir(parents=True)
            (out / "pkg.d").write_text(f"# env-dep:CARGO_PKG_VERSION=2.9.{n}\n" if n != 28 else "unknown")
        for p in [*root.rglob("*"), root]:
            if p.name != "build-info.json":
                os.utime(p, (DAY, DAY))
        with (patch.object(cache, "ROOT", root), patch.object(cache, "TARGET", root),
              patch.object(cache, "check_host"), patch.object(cache, "idle"),
              patch.object(cache.time, "time", return_value=NOW)):
            self.assertEqual(cache.automatic(False)["paths"], [str(self.rel)])
            self.assertTrue(self.out.exists())
            self.assertEqual(cache.automatic(True)["directories"], 1)
            self.assertFalse(self.out.exists())
            for n in [26, 27, 28]:
                self.assertTrue((root / unit(n).rel).is_dir())
            self.assertEqual(self.keep.read_bytes(), b"test")


if __name__ == "__main__":
    unittest.main()
