"""Fetch one frozen Windows acceptance build. No account data or settings are read."""
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
from threading import Event
import time
import uuid
import zipfile

API = "repos/jacywallny/CodexPlusPlus/actions"
EXE = "codex-plus-plus.exe"
META = ("build-info.json", "SHA256SUMS.txt")
LIMIT = 512 * 1024**2
CHUNK = 4 * 1024**2
FAST_SFTP = 4 * 1024**2  # bytes per second
NETWORK_ERRORS = (ConnectionError, TimeoutError, FileNotFoundError,
                  subprocess.CalledProcessError, subprocess.TimeoutExpired)


class Invalid(Exception):
    """Integrity or host identity failure. Never retry this as a transport problem."""


def report(message):
    print(message, file=sys.stderr, flush=True)


def size(path):
    return path.stat().st_size if path.exists() else 0


def sftp_args(alias):
    # Keep writes sequential so a paused download has a contiguous reget prefix.
    return ["sftp.exe", "-q", "-R", "1", "-B", "131072", "-b", "-", "-o",
            "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
            "-o", "ConnectTimeout=12", "-o", "ServerAliveInterval=10", "-o",
            "ServerAliveCountMax=2", alias]


def check_host(errors):
    if any(s in errors.lower() for s in (b"host key verification failed",
                                          b"remote host identification has changed")):
        raise Invalid("SSH host key verification failed")


def sftp(alias, remote, partial, progress=None, idle=45):
    # The existing jacy proxy selects a LAN socket first. Explicit tunnel retry
    # also handles LAN failure after the TCP handshake, including partial transfers.
    args = sftp_args(alias)
    start = time.monotonic()
    last = start
    count = size(partial)
    report(f"{alias}: SFTP offset {count}")
    command = "reget" if count else "get"
    batch = f'{command} "{remote}" "{partial.name}"\n'.encode()
    with subprocess.Popen(args, cwd=partial.parent, stdin=subprocess.PIPE,
                          stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as child:
        try:
            while True:
                try:
                    _, errors = child.communicate(batch, timeout=1)
                    break
                except subprocess.TimeoutExpired:
                    batch = None
                    now = time.monotonic()
                    current = size(partial)
                    if current > LIMIT:
                        raise Invalid("Oversized JACY archive")
                    if current > count:
                        count, last = current, now
                    if progress:
                        progress(current, now)
                    if now - last > idle or now - start > 1200:
                        raise TimeoutError("SFTP stalled")
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
    if child.returncode:
        check_host(errors)
        raise ConnectionError("SFTP unavailable or interrupted")


def capture(args, stop, timeout, batch=None):
    # A finished local transfer must not wait for a slow probe.
    if stop and stop.is_set():
        raise TimeoutError("Probe cancelled")
    with subprocess.Popen(args, stdin=subprocess.PIPE if batch else subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
        deadline = time.monotonic() + timeout
        try:
            while True:
                try:
                    data, errors = child.communicate(batch, timeout=0.25 if stop else timeout)
                    break
                except subprocess.TimeoutExpired:
                    batch = None
                    if not stop or stop.is_set() or time.monotonic() >= deadline:
                        raise
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
    if child.returncode:
        check_host(errors)
        raise subprocess.CalledProcessError(child.returncode, args)
    return data


def gh(endpoint, *options, stop=None):
    # Let gh handle authentication and signed redirects. Never echo response headers.
    return capture(["gh", "api", "--hostname", "github.com", *options, f"{API}/{endpoint}"],
                   stop, 25 if stop else 90)


def fetch_range(artifact_id, start, total, stop=None):
    end = min(total, start + CHUNK) - 1
    response = gh(f"artifacts/{artifact_id}/zip", "--include", "-H",
                  f"Range: bytes={start}-{end}", stop=stop)
    header, sep, data = response.partition(b"\r\n\r\n")
    lines = header.lower().splitlines()
    status = lines[0].split()[1:2] if lines else []
    if not sep:
        raise Invalid("Missing GitHub response headers")
    if status == [b"200"] and len(data) == total:
        # A server without range support returned the whole ZIP.
        return 0, data
    expected = f"content-range: bytes {start}-{end}/{total}".encode()
    if status != [b"206"] or expected not in lines or len(data) != end - start + 1:
        raise Invalid("GitHub range or byte count mismatch")
    return start, data


def zip_target(artifact, work):
    aid = int(artifact["id"])
    total = int(artifact["size_in_bytes"])
    digest = artifact.get("digest") or ""
    if not 0 < total <= LIMIT or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise Invalid("Invalid GitHub artifact metadata")
    path = work / f"{aid}.zip.part"
    if size(path) > total:
        raise Invalid("Local ZIP exceeds declared size")
    return path, aid, total, digest


def download_zip(artifact, work, stop=None, progress=None, one_chunk=False):
    path, aid, total, digest = zip_target(artifact, work)
    report(f"GitHub artifact {aid}: offset {size(path)} of {total}")
    while size(path) < total:
        start = size(path)
        then = time.monotonic()
        # While SFTP can resume, bound a stalled GitHub chunk to one short attempt.
        request_stop = Event() if progress else stop
        for attempt in range(3):
            try:
                offset, data = fetch_range(aid, start, total, request_stop)
                break
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                if request_stop or attempt == 2:
                    raise
                time.sleep(2 ** attempt)
        with path.open("ab" if offset else "wb") as stream:
            stream.write(data)
        if size(path) < total:
            if progress:
                progress(total - size(path), len(data) / max(time.monotonic() - then, 0.001))
            if one_chunk:
                return path
    with path.open("rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != "sha256:" + actual:
        path.rename(work / f"{aid}-{uuid.uuid4().hex}.invalid")
        raise Invalid("GitHub ZIP digest mismatch")
    return path


def copy_member(stream, name, length, destination):
    if not 0 < length <= (LIMIT if name == EXE else 1024**2):
        raise Invalid("Unexpected package member length")
    target = destination / name
    with stream, target.open("xb") as out:
        shutil.copyfileobj(stream, out, 256 * 1024)
    if size(target) != length:
        raise Invalid("Truncated package member")


def unpack_jacy(partial, destination):
    if not 0 < size(partial) <= LIMIT:
        raise Invalid("Invalid JACY archive size")
    # Consume the gzip trailer as well. Never extract links or archive-supplied paths.
    with gzip.open(partial, "rb") as stream, tarfile.open(fileobj=stream, mode="r|") as archive:
        expected = {**{n: n for n in META}, f"app/{EXE}": EXE}
        for member in archive:
            name = expected.pop(member.name, None)
            if not name or not member.isfile():
                raise Invalid("Unexpected JACY archive entry")
            copy_member(archive.extractfile(member), name, member.size, destination)
        if expected:
            raise Invalid("Incomplete JACY archive")
        # Read through the gzip trailer to validate its CRC and size.
        if stream.read(65537).strip(b"\0") or stream.read(1):
            raise Invalid("Unexpected trailing JACY archive data")


def github_source(run, attempt, sha, work, stop=None):
    record = json.loads(gh(f"runs/{run}/attempts/{attempt}", stop=stop))
    if (record.get("head_sha") != sha or str(record.get("id")) != run
            or str(record.get("run_attempt")) != attempt
            or record.get("path") != ".github/workflows/pr-build.yml"
            or record.get("event") != "workflow_dispatch"):
        raise Invalid("GitHub run does not match a successful manual build")
    if not record.get("conclusion") and record.get("status") in ("queued", "in_progress", "waiting"):
        raise ConnectionError("GitHub build still pending")
    if record.get("conclusion") != "success":
        raise Invalid("GitHub verification did not pass")
    items = json.loads(gh(f"runs/{run}/artifacts?per_page=100", stop=stop))["artifacts"]
    sources = []
    for suffix in ("build-info", "binaries"):
        matches = [a for a in items if not a["expired"]
                   and a["name"] == f"codex-plus-plus-windows-{suffix}"]
        if len(matches) != 1:
            raise Invalid(f"Missing or ambiguous GitHub {suffix} artifact")
        sources.append(matches[0])
    meta = download_zip(sources[0], work, stop)
    with zipfile.ZipFile(meta) as archive:
        if sorted(archive.namelist()) != sorted(META) or any(
                archive.getinfo(name).file_size > 1024**2 for name in META):
            raise Invalid("Unexpected GitHub metadata")
        info = json.loads(archive.read(META[0]).decode("utf-8-sig"))
        if str(info.get("runAttempt")) != attempt or info.get("commit") != sha or str(info.get("runId")) != run:
            raise Invalid("GitHub manifest belongs to another build attempt")
    return meta, sources[1]


def from_github(run, attempt, sha, work, destination, source=None, progress=None):
    meta, artifact = source or github_source(run, attempt, sha, work)
    binary = download_zip(artifact, work, progress=progress)
    for path, files in ((meta, META), (binary, (EXE,))):
        with zipfile.ZipFile(path) as archive:
            if sorted(archive.namelist()) != sorted(files):
                raise Invalid("Unexpected GitHub ZIP contents")
            for name in files:
                copy_member(archive.open(name), name, archive.getinfo(name).file_size, destination)


def probe(build, work, alias, remote, stop):
    source = github_source(*build, work, stop)
    listing = capture(sftp_args(alias), stop, 15, f'ls -ln "{remote}"\n'.encode())
    lengths = [int(fields[4]) for line in listing.splitlines()
               if len(fields := line.split()) >= 9 and fields[0].startswith(b"-") and fields[4].isdigit()]
    if len(lengths) != 1 or not 0 < lengths[0] <= LIMIT:
        raise Invalid("Unexpected JACY archive size")
    path, _, total, _ = zip_target(source[1], work)
    offset = size(path)
    start = time.monotonic()
    download_zip(source[1], work, stop, one_chunk=True)
    speed = (size(path) - offset) / max(time.monotonic() - start, 0.001)
    return source, lengths[0], total - size(path), speed


def faster(candidate, current):
    return candidate + 5 < current and candidate < 0.8 * current


class SwitchRoute(Exception):
    pass


def adaptive_sftp(build, work, alias, remote, partial, destination):
    """Keep JACY busy while measuring an eligible GitHub chunk in the background."""
    stop = Event()
    pending = None
    started = time.monotonic()
    retry_at = started + 5
    samples = [(started, size(partial))]
    choice = None

    def progress(count, now):
        nonlocal retry_at, pending, choice
        samples.append((now, count))
        while len(samples) > 2 and samples[1][0] <= now - 10:
            samples.pop(0)
        speed = (count - samples[0][1]) / max(now - samples[0][0], 0.001)
        if pending is None and now >= retry_at and speed < FAST_SFTP:
            pending = pool.submit(probe, build, work, alias, remote, stop)
        if pending is None or not pending.done():
            return
        try:
            source, length, remaining, gh_speed = pending.result()
        except NETWORK_ERRORS:
            report("GitHub probe unavailable, continuing SFTP")
        else:
            sftp_eta = max(0, length - count) / max(speed, 1)
            gh_eta = remaining / max(gh_speed, 1)
            report(f"SFTP {speed/1e6:.2f} MB/s ({sftp_eta:.0f}s left), "
                   f"GitHub {gh_speed/1e6:.2f} MB/s ({gh_eta:.0f}s left)")
            if faster(gh_eta, sftp_eta):
                choice = source, sftp_eta
                raise SwitchRoute
        pending = None
        retry_at = now + 30

    with ThreadPoolExecutor(max_workers=1) as pool:
        try:
            sftp(alias, remote, partial, progress)
        except SwitchRoute:
            pass
        finally:
            stop.set()
            if pending:
                try:
                    pending.result()
                except NETWORK_ERRORS:
                    pass
    if choice is None:
        return False
    source, sftp_eta = choice
    report(f"Switching to GitHub, preserving {size(partial)} SFTP bytes")
    slow_chunks = 0

    def check_speed(remaining, speed):
        nonlocal slow_chunks
        slow_chunks = slow_chunks + 1 if faster(sftp_eta, remaining / max(speed, 1)) else 0
        if slow_chunks >= 2:
            raise SwitchRoute

    try:
        from_github(*build, work, destination, source, check_speed)
        return True
    except (SwitchRoute, *NETWORK_ERRORS):
        report("GitHub degraded, resuming SFTP and preserving ZIP progress")
        sftp(alias, remote, partial)
        return False


def receive(run, attempt, sha, work, destination):
    partial = work / "acceptance.tar.gz.part"
    remote = f"/E:/codexpp-runner/acceptance/{run}-{attempt}-{sha}/acceptance.tar.gz"
    for alias in ("jacy", "jacy-jiaoyuelian"):
        try:
            if adaptive_sftp((run, attempt, sha), work, alias, remote, partial, destination):
                return
        except (ConnectionError, TimeoutError, FileNotFoundError):
            report(f"{alias} unavailable, keeping {size(partial)} bytes")
            continue
        try:
            unpack_jacy(partial, destination)
        except (Invalid, gzip.BadGzipFile, EOFError, tarfile.TarError):
            partial.rename(work / f"{uuid.uuid4().hex}.invalid")
            raise
        report(f"{alias}: received {size(partial)} compressed bytes")
        return
    from_github(run, attempt, sha, work, destination)


def main(run, attempt, sha, root, target):
    import msvcrt
    key = f"{run}-{attempt}-{sha}"
    if not re.fullmatch(r"[1-9][0-9]{0,19}-[1-9][0-9]{0,3}-[a-f0-9]{40}", key):
        raise Invalid("Invalid build key")
    work = Path(root) / ".transfers" / key
    work.mkdir(parents=True, exist_ok=True)
    with (work / "transfer.lock").open("a+b") as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as error:
            raise Invalid("Another process is fetching this build or the cache is locked") from error
        receive(run, attempt, sha, work, Path(target))


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except subprocess.TimeoutExpired:
        report("GitHub request timed out. Retry to resume.")
        sys.exit(1)
    except subprocess.CalledProcessError as error:
        report(f"GitHub request failed (exit {error.returncode}). Check gh authentication and connectivity.")
        sys.exit(1)
    except Exception as error:
        report(str(error) if isinstance(error, Invalid) else f"Transfer failed ({type(error).__name__})")
        sys.exit(1)
