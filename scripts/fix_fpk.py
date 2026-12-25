#!/usr/bin/env python3
"""Fix POSIX permissions and symlink targets in a Windows-built FPK."""
import hashlib
import io
import os
import pathlib
import re
import sys
import tarfile

SRC = pathlib.Path(sys.argv[1])
DST = pathlib.Path(sys.argv[2])
TMP = SRC.parent / "_app_raw.tgz"
NEW_APP = SRC.parent / "_app_fixed.tgz"


def make_ti(m, arcname=None, mode=None, linkname=None):
    ti = tarfile.TarInfo(arcname or m.name)
    ti.type = m.type
    ti.uid = ti.gid = 0
    ti.uname = ti.gname = "root"
    ti.mtime = m.mtime
    ti.size = m.size
    ti.pax_headers = {}
    if m.issym() or m.islnk():
        ti.linkname = (linkname or m.linkname).replace("\\", "/")
        ti.mode = 0o777
    elif m.isdir():
        ti.mode = 0o755
    else:
        ti.mode = mode if mode is not None else 0o644
    return ti


def is_script(name):
    parts = name.split("/")
    return (parts[0] == "cmd" and len(parts) > 1) or (
        parts[0] == "adapter" and len(parts) > 1
    )


def main():
    # 1. Extract raw app.tgz and its member metadata
    with tarfile.open(SRC, "r:gz") as outer, open(TMP, "wb") as fh:
        src = outer.extractfile("app.tgz")
        while True:
            chunk = src.read(1 << 20)
            if not chunk:
                break
            fh.write(chunk)

    # 2. Rebuild app.tgz with proper POSIX modes and forward-slash symlinks
    print("==> Rebuilding app.tgz")
    with tarfile.open(TMP, "r:gz") as inner, tarfile.open(
        NEW_APP, "w:gz", compresslevel=6
    ) as out:
        for m in inner:
            ti = make_ti(m, mode=0o755 if is_script(m.name) else 0o644)
            if m.isfile():
                out.addfile(ti, inner.extractfile(m))
            else:
                out.addfile(ti)

    md5 = hashlib.md5()
    with open(NEW_APP, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            md5.update(chunk)
    print(f"    app.tgz MD5: {md5.hexdigest()} ({NEW_APP.stat().st_size / 1048576:.1f} MB)")

    # 3. Rebuild outer FPK, updating manifest checksum and cmd permissions
    print(f"==> Rebuilding {DST}")
    with tarfile.open(SRC, "r:gz") as outer, tarfile.open(
        DST, "w:gz", compresslevel=6
    ) as out:
        for m in outer:
            if m.name == "app.tgz":
                ti = make_ti(m, mode=0o644)
                ti.size = NEW_APP.stat().st_size
                with open(NEW_APP, "rb") as fh:
                    out.addfile(ti, fh)
            elif m.name == "manifest":
                text = outer.extractfile(m).read().decode("utf-8")
                text = re.sub(
                    r"(?m)^checksum\s*=.*$",
                    f"checksum              = {md5.hexdigest()}",
                    text,
                )
                payload = text.encode("utf-8")
                ti = make_ti(m, mode=0o644)
                ti.size = len(payload)
                out.addfile(ti, io.BytesIO(payload))
            else:
                ti = make_ti(m, mode=0o755 if is_script(m.name) else 0o644)
                if m.isfile():
                    out.addfile(ti, outer.extractfile(m))
                else:
                    out.addfile(ti)

    TMP.unlink(missing_ok=True)
    NEW_APP.unlink(missing_ok=True)
    print(f"==> Fixed: {DST} ({DST.stat().st_size / 1048576:.1f} MB)")


if __name__ == "__main__":
    main()
