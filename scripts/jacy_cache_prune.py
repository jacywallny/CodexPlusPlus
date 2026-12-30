"""JACY 直连构建缓存。默认只查看，计划任务仅处理过期的 Debug 产物。"""
from __future__ import annotations

import argparse
from collections import defaultdict
from contextlib import ExitStack, contextmanager
import csv
from dataclasses import dataclass
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import time
import uuid


ROOT = Path(r"E:\codexpp-preflight")
TARGET = ROOT / "target"
HOME = ROOT / "cache-maintenance"
DAY = 86400
LIMIT = 20 * 1024**3
PKG = re.compile(r"codex-plus-(core|manager|data|launcher|mobile-relay)")
HASH = re.compile(r"[a-f0-9]{16}")
INC = re.compile(r"([a-zA-Z0-9_]+)-[a-z0-9]{13}")
VERSION = re.compile(r"(\d+)\.(\d+)\.(\d+)(?:\+(\d+))?")
BUSY = {"cargo.exe", "cargo-nextest.exe", "rustc.exe", "rustdoc.exe", "rust-lld.exe",
        "link.exe", "lld-link.exe", "makensis.exe", "runner.worker.exe", "gh.exe", "scp.exe"}


class Busy(Exception):
    pass


def ordinary(path, directory=True):
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if not expected(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
        raise ValueError(f"Refusing link or unexpected file type: {path}")
    return info


def check_root(path):
    for parent in [*reversed(path.parents), path]:
        ordinary(parent)
    if path.resolve(strict=True) != path.absolute():
        raise ValueError(f"Unexpected directory: {path}")


def eligible_path(rel):
    p = rel.parts
    return ((len(p) == 4 and p[:2] == ("debug", "build") and PKG.fullmatch(p[2]) and HASH.fullmatch(p[3]))
            or (len(p) == 3 and p[:2] == ("debug", "incremental") and INC.fullmatch(p[2])))


def version(text):
    m = VERSION.fullmatch(text)
    if not m:
        raise ValueError("Unrecognized package version")
    return tuple(map(int, m.groups()[:3]))


def dep_version(path):
    # 只读 Cargo 明确记录的版本。不能根据文件夹哈希或编译日期推测版本号。
    out = path / "out"
    if not out.is_dir():
        return None
    ordinary(out)
    versions = set()
    for dep in out.glob("*.d"):
        if ordinary(dep, False).st_size > 8 * 1024**2:
            return None
        for match in re.findall(rb"(?m)^# env-dep:CARGO_PKG_VERSION=([^\r\n]+)", dep.read_bytes()):
            versions.add(version(match.decode("ascii")))
    return next(iter(versions)) if len(versions) == 1 else None


@dataclass(frozen=True)
class Unit:
    rel: Path
    newest: float
    size: int
    files: int
    digest: str
    pkg_version: tuple | None = None


def snapshot(path, rel):
    check_root(path)
    signature = hashlib.sha256()
    total = count = 0
    newest = 0
    todo = [path]
    while todo:
        folder = todo.pop()
        ordinary(folder)
        for item in sorted(folder.iterdir()):
            info = item.lstat()
            is_dir = stat.S_ISDIR(info.st_mode)
            if getattr(info, "st_file_attributes", 0) & 0x400 or not (is_dir or stat.S_ISREG(info.st_mode)):
                raise ValueError(f"Unsafe entry: {item}")
            ident = (str(item.relative_to(path)), info.st_ino, info.st_size, info.st_mtime_ns)
            signature.update(repr(ident).encode("utf-8"))
            if is_dir:
                todo.append(item)
            else:
                count += 1
                total += info.st_size
                newest = max(newest, info.st_mtime)
    v = dep_version(path) if rel.parts[:2] == ("debug", "build") else None
    return Unit(rel, newest, total, count, signature.hexdigest(), v)


def debug_units(target):
    for sub in ("build", "incremental"):
        parent = target / "debug" / sub
        check_root(parent)
        for item in parent.iterdir():
            if sub == "build":
                if not PKG.fullmatch(item.name):
                    continue
                ordinary(item)
                paths = item.iterdir()
            else:
                paths = [item]
            for path in paths:
                rel = path.relative_to(target)
                if eligible_path(rel):
                    yield snapshot(path, rel)


def released_versions(root):
    releases = {}
    check_root(root / "release")
    for d in (root / "release").iterdir():
        if not re.fullmatch(r"v\d+\.\d+\.\d+(?:\.\d+)?", d.name):
            continue
        ordinary(d)
        f = d / "build-info.json"
        if not f.is_file():
            continue
        info = ordinary(f, False)
        data = json.loads(f.read_text(encoding="utf-8-sig"))
        v = version(data["version"])
        if (data.get("repository") != "jacywallny/CodexPlusPlus" or data.get("releaseTag") != d.name
                or d.name != "v" + data["version"].replace("+", ".")):
            continue
        releases[v] = max(info.st_mtime, releases.get(v, 0))
    return releases


def choose(units, releases, current, now, limit=LIMIT):
    # 保留最近两个不同的基础版本和当前源码，版本线索不足时不自动回收。
    versions = sorted(releases, reverse=True)
    if len(versions) < 3:
        return []
    keep = {*versions[:2], current}
    cutoff = min(now - 14 * DAY, releases[versions[2]])
    if any(releases[v] <= cutoff for v in versions[:2]):
        return []
    groups = defaultdict(list)
    pool = []
    for u in units:
        if not eligible_path(u.rel) or not u.files:
            continue
        if u.rel.parts[1] == "build":
            if u.pkg_version in releases and u.pkg_version not in keep and u.pkg_version < current:
                pool.append(u)
        else:
            groups[INC.fullmatch(u.rel.name)[1]].append(u)
    # 增量目录没有版本号。只取早于倒数第三个版本的目录，每个目标还需留下最新两份。
    for batch in groups.values():
        pool.extend(sorted(batch, key=lambda u: u.newest, reverse=True)[2:])
    result = []
    for u in sorted(pool, key=lambda u: (u.newest, str(u.rel))):
        if 0 < u.newest < cutoff and 0 < u.size <= limit:
            result.append(u)
            limit -= u.size
    return result


def idle():
    names = subprocess.check_output(
        [r"C:\Windows\System32\tasklist.exe", "/FO", "CSV", "/NH"],
        creationflags=subprocess.CREATE_NO_WINDOW, timeout=20).decode("mbcs", errors="replace")
    seen = {row[0].lower() for row in csv.reader(names.splitlines()) if row}
    if not seen or "system" not in seen:
        raise Busy("process inventory unavailable")
    if BUSY & seen:
        raise Busy("build or transfer active")


@contextmanager
def debug_locks(target):
    import msvcrt
    check_root(target / "debug")
    with ExitStack() as stack:
        for name in (".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"):
            f = target / "debug" / name
            ordinary(f, False)
            try:
                handle = stack.enter_context(f.open("r+b", buffering=0))
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as error:
                raise Busy("debug target locked") from error
        yield


def purge(folder):
    # 只清理由本次原子改名隔离的目录。逐个核对每个文件，不跟随重解析点。
    check_root(folder)
    for child in folder.iterdir():
        if stat.S_ISDIR(child.lstat().st_mode):
            purge(child)
        else:
            ordinary(child, False)
            child.unlink()
    folder.rmdir()


def retire(target, units, *, allow_retired_profile=False):
    check_root(target)
    for u in units:
        if not eligible_path(u.rel) and not (allow_retired_profile and u.rel == Path("fast-release")):
            raise ValueError(f"Outside cleanup scope: {u.rel}")
        if snapshot(target / u.rel, u.rel) != u:
            raise Busy("cache changed during scan")
    if not units:
        return
    idle()
    group = target / (".retired-" + uuid.uuid4().hex)
    moved = []
    with debug_locks(target):
        group.mkdir()
        try:
            for u in units:
                source = target / u.rel
                check_root(source)
                dest = group / str(len(moved))
                source.rename(dest)
                moved.append((source, dest, u))
        except BaseException:
            for source, dest, _ in reversed(moved):
                dest.rename(source)
            group.rmdir()
            raise
    # 耗时的文件校验与删除不持有 Cargo 锁。发生变动则保留隔离目录。
    for _, dest, u in moved:
        if snapshot(dest, u.rel) != u:
            raise RuntimeError(f"Quarantined cache changed: {dest}")
    purge(group)


def check_host():
    if os.name != "nt" or os.environ.get("COMPUTERNAME", "").upper() != "JACY":
        raise RuntimeError("JACY only")
    check_root(TARGET)


def automatic(apply):
    check_host()
    idle()
    now = time.time()
    if next(TARGET.glob(".retired-*"), None) is not None:
        raise Busy("review previous quarantine")
    package = ROOT / "repo/apps/codex-plus-manager/package.json"
    current = version(json.loads(package.read_text(encoding="utf-8-sig"))["version"])
    releases = released_versions(ROOT)
    recent = [TARGET / "debug", TARGET / "release", ROOT / "release", TARGET, *TARGET.glob("jacy-*.json")]
    if any(now - p.stat().st_mtime < 3600 for p in recent):
        raise Busy("one-hour cooldown")
    units = choose(list(debug_units(TARGET)), releases, current, now)
    summary = dict(mode="scheduled" if apply else "preview", current=current,
                   keep=sorted(releases, reverse=True)[:2], directories=len(units),
                   bytes=sum(u.size for u in units), paths=[str(u.rel) for u in units])
    if apply and units:
        if (released_versions(ROOT) != releases or
                version(json.loads(package.read_text(encoding="utf-8-sig"))["version"]) != current):
            raise Busy("release or checkout changed")
        retire(TARGET, units)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scheduled", action="store_true")
    args = parser.parse_args()
    check_host()
    if args.scheduled:
        check_root(HOME)
        log_path = HOME / "history.jsonl"
        if os.path.lexists(log_path):
            ordinary(log_path, False)
    code = 0
    try:
        result = automatic(args.scheduled)
    except Busy as error:
        result = dict(skipped=str(error))
    except Exception as error:
        result = dict(error=str(error))
        code = 1
    line = json.dumps(dict(time=datetime.now().astimezone().isoformat(), **result), ensure_ascii=True)
    if args.scheduled:
        with log_path.open("a", encoding="utf-8") as log:
            log.write(line + "\n")
    else:
        print(line)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
