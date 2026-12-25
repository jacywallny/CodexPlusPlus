"""Fetch one frozen Windows acceptance build. No account data or settings are read."""
import gzip
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import time
import uuid
import zipfile

API = "repos/jacywallny/CodexPlusPlus/actions"
EXE = "codex-plus-plus.exe"
META = ("build-info.json", "SHA256SUMS.txt")
LIMIT = 512 * 1024**2
CHUNK = 4 * 1024**2


class Invalid(Exception):
    """Integrity or host identity failure. Never retry this as a transport problem."""


def report(message):
    print(message, file=sys.stderr, flush=True)


def size(path):
    return path.stat().st_size if path.exists() else 0


def sftp(alias, remote, partial, idle=45):
    # The existing jacy proxy selects a LAN socket first. Explicit tunnel retry
    # also handles LAN failure after the TCP handshake, including partial transfers.
    args = ["sftp.exe", "-q", "-b", "-", "-o", "BatchMode=yes", "-o",
            "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o",
            "ConnectTimeout=12", "-o", "ServerAliveInterval=10", "-o",
            "ServerAliveCountMax=2", alias]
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
                    if now - last > idle or now - start > 1200:
                        raise TimeoutError("SFTP stalled")
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
    if child.returncode:
        if any(s in errors.lower() for s in (b"host key verification failed",
                                             b"remote host identification has changed")):
            raise Invalid("SSH host key verification failed")
        raise ConnectionError("SFTP unavailable or interrupted")


def gh(endpoint, *options):
    # Let gh handle authentication and signed redirects. Never echo response headers.
    return subprocess.check_output(
        ["gh", "api", "--hostname", "github.com", *options, f"{API}/{endpoint}"],
        stderr=subprocess.DEVNULL, timeout=90)


def fetch_range(artifact_id, start, total):
    end = min(total, start + CHUNK) - 1
    response = gh(f"artifacts/{artifact_id}/zip", "--include", "-H",
                  f"Range: bytes={start}-{end}")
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


def download_zip(artifact, work):
    aid = int(artifact["id"])
    total = int(artifact["size_in_bytes"])
    digest = artifact.get("digest") or ""
    if not 0 < total <= LIMIT or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise Invalid("Invalid GitHub artifact metadata")
    path = work / f"{aid}.zip.part"
    if size(path) > total:
        raise Invalid("Local ZIP exceeds declared size")
    report(f"GitHub artifact {aid}: offset {size(path)} of {total}")
    while size(path) < total:
        for attempt in range(3):
            try:
                offset, data = fetch_range(aid, size(path), total)
                break
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                if attempt == 2:
                    raise
                time.sleep(2 ** attempt)
        with path.open("ab" if offset else "wb") as stream:
            stream.write(data)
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


def from_github(run, attempt, sha, work, destination):
    record = json.loads(gh(f"runs/{run}/attempts/{attempt}"))
    if (record.get("head_sha") != sha or str(record.get("id")) != run
            or str(record.get("run_attempt")) != attempt or record.get("conclusion") != "success"
            or record.get("path") != ".github/workflows/pr-build.yml"
            or record.get("event") != "workflow_dispatch"):
        raise Invalid("GitHub run does not match a successful manual build")
    items = json.loads(gh(f"runs/{run}/artifacts?per_page=100"))["artifacts"]
    for suffix, files in (("build-info", META), ("binaries", (EXE,))):
        matches = [a for a in items if not a["expired"]
                   and a["name"] == f"codex-plus-plus-windows-{suffix}"]
        if len(matches) != 1:
            raise Invalid(f"Missing or ambiguous GitHub {suffix} artifact")
        path = download_zip(matches[0], work)
        with zipfile.ZipFile(path) as archive:
            if sorted(archive.namelist()) != sorted(files):
                raise Invalid("Unexpected GitHub ZIP contents")
            for name in files:
                copy_member(archive.open(name), name, archive.getinfo(name).file_size, destination)
        if suffix == "build-info":
            info = json.loads((destination / META[0]).read_text(encoding="utf-8-sig"))
            if str(info.get("runAttempt")) != attempt or info.get("commit") != sha:
                raise Invalid("GitHub manifest belongs to another build attempt")


def receive(run, attempt, sha, work, destination):
    partial = work / "acceptance.tar.gz.part"
    remote = f"/E:/codexpp-runner/acceptance/{run}-{attempt}-{sha}/acceptance.tar.gz"
    for alias in ("jacy", "jacy-jiaoyuelian"):
        try:
            sftp(alias, remote, partial)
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
