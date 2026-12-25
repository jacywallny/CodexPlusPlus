"""Offline tests. No runtime settings, JACY or GitHub connections are touched."""
import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch
from concurrent.futures import Future
import zipfile

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
import acceptance_transfer as transfer

SHA = "a" * 40
BUILD = ("123", "2", SHA)
BODY = b"sample EXE"
INFO = {"repository": "jacywallny/CodexPlusPlus", "runnerOS": "Windows", "runId": "123",
        "runAttempt": "2", "commit": SHA, "buildMode": "checked", "testFilter": "", "version": "fixture"}
FILES = {"build-info.json": json.dumps(INFO).encode(),
         "SHA256SUMS.txt": (hashlib.sha256(BODY).hexdigest() + "  codex-plus-plus.exe\n").encode(),
         "app/codex-plus-plus.exe": BODY}


def bundle(files):
    buffer = io.BytesIO()
    with tarfile.open(mode="w:gz", fileobj=buffer) as tar:
        for name, content in files.items():
            item = tarfile.TarInfo(name)
            item.size = len(content)
            tar.addfile(item, io.BytesIO(content))
    return buffer.getvalue()


def zip_data(files):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return buffer.getvalue()


def item(i, data, suffix):
    return {"name": "codex-plus-plus-windows-" + suffix, "expired": False, "id": i,
            "size_in_bytes": len(data), "digest": "sha256:" + hashlib.sha256(data).hexdigest()}


def response(start, end, data):
    return (f"HTTP/2.0 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{len(data)}"
            f"\r\n\r\n").encode() + data[start:end + 1]


class TransferTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.work = Path(self.temp.name)
        self.out = self.work / "new"
        self.out.mkdir()

    def run_selection(self, responses, count=100, fallback=False):
        raw = bundle(FILES)
        calls = []

        def fake_sftp(alias, remote, partial, progress=None):
            calls.append(transfer.size(partial))
            if progress:
                partial.write_bytes(raw[:count])
                start = time.monotonic()
                for t in (6, 7, 8, 39, 40):
                    progress(count, start + t)
            else:
                self.assertTrue(fallback)
                self.assertEqual(partial.read_bytes(), raw[:count])
            partial.write_bytes(raw)

        def submit(func, *args):
            f = Future()
            try:
                f.set_result(func(*args))
            except Exception as error:
                f.set_exception(error)
            return f

        def github(*args):
            self.assertEqual(args[5], "source")
            if fallback:
                args[6](1000, 1)
                args[6](999, 1)
                self.fail("two slow chunks should switch back")
            (self.out / "github").touch()

        with patch.object(transfer, "sftp", fake_sftp), \
                patch.object(transfer.ThreadPoolExecutor, "submit", side_effect=submit), \
                patch.object(transfer, "probe", side_effect=responses) as probe, \
                patch.object(transfer, "from_github", github):
            transfer.receive(*BUILD, self.work, self.out)
        return calls, probe.call_count

    def test_tunnel_running_until_github_ready(self):
        calls, probes = self.run_selection([ConnectionError(), ("source", 300, 150, 100)])
        self.assertEqual((calls, probes), ([0], 2))
        self.assertTrue((self.out / "github").exists())
        self.assertEqual((self.work / "acceptance.tar.gz.part").stat().st_size, 100)

    def test_nearly_done_tunnel_beats_faster_zip(self):
        self.run_selection([("source", 300, 1000, 100)] * 2, count=298)
        self.assertEqual((self.out / transfer.EXE).read_bytes(), BODY)

    def test_slow_github_resumes_same_sftp_prefix(self):
        calls, _ = self.run_selection([("source", 300, 150, 100)], fallback=True)
        self.assertEqual(calls, [0, 100])
        self.assertEqual((self.out / transfer.EXE).read_bytes(), BODY)

    def test_probe_rejects_integrity_failure_even_if_tunnel_works(self):
        with self.assertRaises(transfer.Invalid):
            self.run_selection([transfer.Invalid("mismatch")])
        self.assertFalse(list(self.out.iterdir()))

    def test_no_switch_for_marginal_gain(self):
        self.assertFalse(transfer.faster(81, 100))
        self.assertFalse(transfer.faster(3, 7))
        self.assertTrue(transfer.faster(85, 358))

    def test_pause_running_sftp_leaves_contiguous_prefix(self):
        path = self.work / "acceptance.tar.gz.part"
        script = ("import sys,time\n"
                  "sys.stdin.read()\n"
                  "with open('acceptance.tar.gz.part','wb',buffering=0) as f:\n"
                  "    for i in range(100):\n"
                  "        f.write(bytes([i])*4096)\n"
                  "        time.sleep(0.05)\n")

        def pause(count, now):
            if count:
                raise transfer.SwitchRoute

        with patch.object(transfer, "sftp_args", return_value=[sys.executable, "-B", "-c", script]), \
                self.assertRaises(transfer.SwitchRoute):
            transfer.sftp("jacy", "remote", path, pause)
        expected = b"".join(bytes([i])*4096 for i in range(100))
        self.assertTrue(0 < path.stat().st_size < len(expected))
        self.assertEqual(path.read_bytes(), expected[:path.stat().st_size])

    def test_adaptive_timeout_does_not_retry_stalled_github(self):
        with patch.object(transfer, "gh", side_effect=subprocess.TimeoutExpired("gh", 25)) as api, \
                self.assertRaises(subprocess.TimeoutExpired):
            transfer.download_zip(item(8, b"abc", "binaries"), self.work, progress=lambda *_: None)
        self.assertEqual(api.call_count, 1)

    def test_sftp_completion_cancels_background_probe(self):
        entered = transfer.Event()

        def wait_for_stop(build, work, alias, remote, stop):
            entered.set()
            self.assertTrue(stop.wait(3))
            raise TimeoutError

        def sftp(alias, remote, partial, progress):
            progress(100, time.monotonic() + 6)
            self.assertTrue(entered.wait(3))
            partial.write_bytes(bundle(FILES))

        with patch.object(transfer, "sftp", sftp), patch.object(transfer, "probe", wait_for_stop):
            transfer.receive(*BUILD, self.work, self.out)
        self.assertEqual((self.out / transfer.EXE).read_bytes(), BODY)

    def test_fast_lan_skips_github(self):
        def fast(alias, remote, partial, progress):
            progress(64 * 1024**2, time.monotonic() + 6)
            partial.write_bytes(bundle(FILES))

        with patch.object(transfer, "sftp", fast), patch.object(transfer, "probe") as probe:
            transfer.receive(*BUILD, self.work, self.out)
        probe.assert_not_called()

    def test_background_probe_keeps_first_real_range(self):
        data = zip_data({transfer.EXE: BODY})
        source = (None, item(8, data, "binaries"))
        listing = b"-rw-****** ? 0 0 61592096 Dec 25 12:38 /test/file"
        seen = []

        def fetch(aid, start, total, stop):
            seen.append(start)
            return start, data[start:start + 32]

        with patch.object(transfer, "github_source", return_value=source), \
                patch.object(transfer, "capture", return_value=listing), \
                patch.object(transfer, "fetch_range", fetch):
            _, length, remaining, rate = transfer.probe(BUILD, self.work, "jacy", "/test/file", transfer.Event())
            self.assertEqual((length, remaining), (61592096, len(data) - 32))
            self.assertGreater(rate, 0)
            self.assertEqual(transfer.download_zip(source[1], self.work).read_bytes(), data)
        self.assertEqual(seen[:2], [0, 32])

    def test_pending_github_does_not_request_artifacts(self):
        record = dict(head_sha=SHA, id=123, run_attempt=2, status="in_progress", conclusion=None,
                      path=".github/workflows/pr-build.yml", event="workflow_dispatch")
        with patch.object(transfer, "gh", return_value=json.dumps(record)) as api, \
                self.assertRaises(ConnectionError):
            transfer.github_source(*BUILD, self.work)
        self.assertEqual(api.call_count, 1)

    def test_lan_to_tunnel_reuses_prefix(self):
        raw = bundle(FILES)
        routes = []

        def sftp(alias, remote, partial, progress):
            routes.append(alias)
            self.assertIn("/123-2-" + SHA + "/", remote)
            if len(routes) == 1:
                partial.write_bytes(raw[:64])
                raise TimeoutError
            self.assertEqual(partial.read_bytes(), raw[:64])
            with partial.open("ab") as stream:
                stream.write(raw[64:])

        with patch.object(transfer, "sftp", sftp):
            transfer.receive(*BUILD, self.work, self.out)
        self.assertEqual(routes, ["jacy", "jacy-jiaoyuelian"])
        self.assertEqual((self.out / transfer.EXE).read_bytes(), BODY)

    def test_tunnel_to_github_resumes_separate_zip(self):
        payloads = [zip_data({k: FILES[k] for k in transfer.META}), zip_data({transfer.EXE: BODY})]
        artifacts = [item(i, data, suffix) for i, (data, suffix) in
                     enumerate(zip(payloads, ("build-info", "binaries")))]
        (self.work / "1.zip.part").write_bytes(payloads[1][:11])
        (self.work / "acceptance.tar.gz.part").write_bytes(b"prefix")
        starts = []

        def api(endpoint, *args, stop=None):
            if "attempts/" in endpoint:
                return json.dumps({"head_sha": SHA, "id": 123, "run_attempt": 2, "conclusion": "success",
                                   "event": "workflow_dispatch", "path": ".github/workflows/pr-build.yml"})
            if "artifacts?" in endpoint:
                return json.dumps({"artifacts": artifacts})
            i = int(endpoint.split("/")[1])
            start, end = map(int, args[-1].split("=")[1].split("-"))
            starts.append((i, start))
            return response(start, end, payloads[i])

        with patch.object(transfer, "sftp", side_effect=ConnectionError) as sftp, \
                patch.object(transfer, "gh", api), patch.object(transfer, "CHUNK", 32):
            transfer.receive(*BUILD, self.work, self.out)
        self.assertEqual(sftp.call_count, 2)
        self.assertEqual([n for i, n in starts if i == 1][:2], [11, 43])
        self.assertEqual((self.out / transfer.EXE).read_bytes(), BODY)

    def test_wrong_host_key_stops_fallback(self):
        with patch.object(transfer, "sftp", side_effect=transfer.Invalid("host key")) as sftp, \
                patch.object(transfer, "gh") as gh, self.assertRaises(transfer.Invalid):
            transfer.receive(*BUILD, self.work, self.out)
        self.assertEqual(sftp.call_count, 1)
        gh.assert_not_called()

    def test_failed_build_cannot_supply_artifacts(self):
        with patch.object(transfer, "gh", return_value='{"conclusion":"failure"}') as gh, \
                self.assertRaises(transfer.Invalid):
            transfer.from_github(*BUILD, self.work, self.out)
        self.assertEqual(gh.call_count, 1)

    def test_invalid_range_keeps_original_prefix(self):
        path = self.work / "5.zip.part"
        path.write_bytes(b"abc")
        with patch.object(transfer, "gh", return_value=response(2, 5, b"abcdef")), \
                self.assertRaises(transfer.Invalid):
            transfer.download_zip(item(5, b"abcdef", "binaries"), self.work)
        self.assertEqual(path.read_bytes(), b"abc")

    def test_ignored_range_replaces_prefix_and_checks_digest(self):
        (self.work / "5.zip.part").write_bytes(b"abc")
        with patch.object(transfer, "gh", return_value=b"HTTP/1.1 200 OK\r\n\r\nabcdef"):
            path = transfer.download_zip(item(5, b"abcdef", "binaries"), self.work)
            self.assertEqual(path.read_bytes(), b"abcdef")
            with self.assertRaises(transfer.Invalid):
                transfer.download_zip(item(6, b"xxxxxx", "binaries"), self.work)

    def test_github_network_retry(self):
        with patch.object(transfer, "gh", side_effect=[subprocess.TimeoutExpired("gh", 1),
                                                       response(0, 2, b"abc")]), \
                patch.object(transfer.time, "sleep"):
            self.assertEqual(transfer.download_zip(item(4, b"abc", "binaries"), self.work).read_bytes(), b"abc")

    def test_archive_path_traversal_rejected(self):
        p = self.work / "bad.tar.gz"
        p.write_bytes(bundle({"../escape": b"no"}))
        with self.assertRaises(transfer.Invalid):
            transfer.unpack_jacy(p, self.out)
        self.assertFalse((self.work / "escape").exists())

    def test_incomplete_tar_rejected(self):
        p = self.work / "partial"
        p.write_bytes(bundle(FILES)[:-6])
        with self.assertRaises((EOFError, tarfile.TarError, transfer.Invalid)):
            transfer.unpack_jacy(p, self.out)

    def test_second_invocation_resumes_after_both_routes_failed(self):
        raw = bundle(FILES)
        partial = self.work / "acceptance.tar.gz.part"

        def interrupted(alias, remote, path, progress):
            path.write_bytes(raw[:100])
            raise ConnectionError

        with patch.object(transfer, "sftp", interrupted), patch.object(transfer, "gh", side_effect=ConnectionError):
            with self.assertRaises(ConnectionError):
                transfer.receive(*BUILD, self.work, self.out)
        self.assertEqual(partial.read_bytes(), raw[:100])

        def resumed(alias, remote, path, progress):
            self.assertEqual(path.read_bytes(), raw[:100])
            with path.open("ab") as stream:
                stream.write(raw[100:])

        with patch.object(transfer, "sftp", resumed), patch.object(transfer, "gh") as gh:
            transfer.receive(*BUILD, self.work, self.out)
        gh.assert_not_called()
        self.assertEqual((self.out / transfer.EXE).read_bytes(), BODY)

    @unittest.skipUnless(sys.platform == "win32", "Windows byte-range lock")
    def test_concurrent_writer_cannot_append_to_active_download(self):
        import msvcrt
        work = self.work / ".transfers" / "-".join(BUILD)
        work.mkdir(parents=True)
        with (work / "transfer.lock").open("a+b") as lock, patch.object(transfer, "receive") as receive:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            with self.assertRaises(transfer.Invalid):
                transfer.main(*BUILD, self.work, self.out)
            receive.assert_not_called()

    @unittest.skipUnless(sys.platform == "win32", "Windows acceptance entry point")
    def test_powershell_verifies_before_cache_publication(self):
        entry = self.work / "Get-WindowsAcceptancePackage.ps1"
        shutil.copyfile(SCRIPTS / entry.name, entry)
        # Inject a fixture transport in the disposable copy only.
        (self.work / "acceptance_transfer.py").write_text(
            (SCRIPTS / "acceptance_transfer.py").read_text(encoding="utf8").replace(
                'if __name__ == "__main__":',
                'def sftp(alias, remote, partial, progress):\n    partial.write_bytes(Path(__file__).with_name("sample").read_bytes())\n\n'
                'if __name__ == "__main__":'), encoding="utf8")
        cmd = ["pwsh.exe", "-NoProfile", "-File", str(entry), "-RunId", "123", "-RunAttempt", "2",
               "-Commit", SHA, "-FromJacy", "-CacheRoot", str(self.out)]
        sample = self.work / "sample"
        for files in ({"app/codex-plus-plus.exe": b"changed"},
                      {"build-info.json": json.dumps({**INFO, "runAttempt": 1}).encode()},
                      {"build-info.json": json.dumps({**INFO, "testFilter": "only"}).encode()}):
            sample.write_bytes(bundle({**FILES, **files}))
            result = subprocess.run(cmd, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(list(self.out.glob("123-*")))
        sample.write_bytes(bundle(FILES))
        result = subprocess.run(cmd, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(next(self.out.glob("123-*/codex-plus-plus.exe")).read_bytes(), BODY)
        sample.write_bytes(b"unused")
        result = subprocess.run(cmd, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
