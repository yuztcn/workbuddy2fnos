#!/usr/bin/env bash
# Build a fnOS FPK from the official WorkBuddy Linux deb.
#
# The GitHub repository only carries the fnOS adaptation layer (adapter, UI,
# lifecycle scripts and icons).  The large Electron runtime is downloaded from
# the official update feed at build time, unpacked from app.asar, and combined
# with the adaptation layer before fnpack produces the final .fpk.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="${BUILD_DIR:-$ROOT/_build}"
UPDATE_URL="${UPDATE_URL:-https://www.workbuddy.cn/v2/update?platform=workbuddy-linux-x64-deb}"
# fnpack is shipped per-platform.  tools/fnpack is the Linux ELF build and only
# runs on Linux/macOS; on Windows the official build lives outside the repo
# (e.g. C:\Tools\fnpack.exe), so resolve it automatically instead of failing.
resolve_fnpack() {
    local candidate
    for candidate in \
        "$ROOT/tools/fnpack" \
        "/c/Tools/fnpack.exe" \
        "C:/Tools/fnpack.exe" \
        "$HOME/Tools/fnpack.exe"; do
        [ -f "$candidate" ] && [ -x "$candidate" ] && { printf '%s\n' "$candidate"; return 0; }
    done
    return 1
}
FNPACK="${FNPACK:-$(resolve_fnpack || printf '%s' "$ROOT/tools/fnpack")}"

log() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# Replace a scratch directory without a bulk recursive delete.  Old copies are
# kept aside so the user can remove them deliberately.
fresh_dir() {
    local dir="$1"
    if [ -e "$dir" ]; then
        mv "$dir" "${dir}.old-$(date +%s)" || die "cannot rotate $dir"
    fi
    mkdir -p "$dir"
}

command -v curl >/dev/null || die "curl is required"
command -v python3 >/dev/null || die "python3 is required"
command -v tar >/dev/null || die "tar is required"
[ -x "$FNPACK" ] || die "fnpack not executable: $FNPACK"
# ar/xz are only needed by the native deb extractor; Windows Git Bash hosts
# can fall back to scripts/unpack_deb.py (pure Python lzma + tarfile).
HAVE_AR=1
command -v ar >/dev/null 2>&1 && command -v xz >/dev/null 2>&1 || HAVE_AR=0

mkdir -p "$BUILD_DIR"

# ---------------------------------------------------------------------------
# 1. Resolve the newest official Linux build.
# ---------------------------------------------------------------------------
log "Querying official update feed"
META="$BUILD_DIR/update.json"
curl -fsSL --max-time 60 "$UPDATE_URL" -o "$META"

python3 - "$META" <<'PY' > "$BUILD_DIR/meta.txt"
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    meta = json.load(fh)
print(meta["version"], meta["url"], meta.get("sha256hash", ""))
PY
# Windows hosts: python3 writes CRLF, and a stray \r on the trailing field makes
# the later `sha256sum -c` line malformed ("no properly formatted checksum lines").
read -r VERSION DEB_URL SHA256 < <(tr -d '\r' < "$BUILD_DIR/meta.txt")
[ -n "${VERSION:-}" ] && [ -n "${DEB_URL:-}" ] || die "update feed did not return version/url"
echo "    official version: $VERSION"

# ---------------------------------------------------------------------------
# 2. Download and verify the deb (cached between local builds).
# ---------------------------------------------------------------------------
DEB="$BUILD_DIR/workbuddy-$VERSION.deb"
if [ ! -s "$DEB" ]; then
    log "Downloading official deb"
    curl -fL --retry 3 --connect-timeout 30 -o "$DEB" "$DEB_URL"
else
    log "Using cached deb: $DEB"
fi
if [ -n "$SHA256" ]; then
    log "Verifying sha256"
    printf '%s  %s\n' "$SHA256" "$DEB" | sha256sum -c -
fi

# ---------------------------------------------------------------------------
# 3. Unpack the deb.  tar can report utime failures inside containers; those
#    are harmless because the payload itself is still written.
# ---------------------------------------------------------------------------
SRC="$BUILD_DIR/deb"
if [ "${SKIP_UNPACK:-0}" = "1" ] && [ -f "$SRC/opt/WorkBuddy/resources/app.asar" ]; then
    log "Reusing unpacked deb payload"
else
    log "Unpacking deb"
    fresh_dir "$SRC"
    if [ "$HAVE_AR" = "1" ]; then
        (
            cd "$SRC"
            ar x "$DEB"
            tar -xJf data.tar.xz -C "$SRC" 2>/dev/null || true
        )
    else
        # Windows Git Bash / minimal hosts: ar + xz may be unavailable, and
        # tar chokes on terminfo filenames containing control characters.
        # The pure-Python extractor handles both cases.
        python3 "$ROOT/scripts/unpack_deb.py" "$DEB" "$SRC"
    fi
fi
RES="$SRC/opt/WorkBuddy/resources"
[ -f "$RES/app.asar" ] || die "app.asar missing from deb payload"

# ---------------------------------------------------------------------------
# 4. Materialise runtime/ from app.asar.  The fnOS port runs the daemon with
#    the system Node.js, which cannot require files directly out of an asar.
# ---------------------------------------------------------------------------
log "Extracting app.asar into runtime/"
RUNTIME="$BUILD_DIR/runtime"
fresh_dir "$RUNTIME"
python3 "$ROOT/scripts/extract_asar.py" "$RES/app.asar" "$RES/app.asar.unpacked" "$RUNTIME"

# Native modules and other pre-unpacked helpers live beside the archive.
if [ -d "$RES/app.asar.unpacked" ]; then
    cp -a --no-preserve=timestamps "$RES/app.asar.unpacked/." "$RUNTIME/" 2>/dev/null || true
fi

# Electron resolves bundled assets through <resourcesPath>/app.asar.unpacked.
# The lifecycle scripts recreate these links on install; doing it here as well
# keeps the packaged payload self-consistent.
mkdir -p "$RUNTIME/app.asar.unpacked"
for d in cli resources node_modules main; do
    [ -e "$RUNTIME/app.asar.unpacked/$d" ] || ln -s "../$d" "$RUNTIME/app.asar.unpacked/$d"
done

[ -f "$RUNTIME/main/daemon-app-server-entry.js" ] || die "daemon entry missing after asar extraction"
[ -f "$RUNTIME/package.json" ] || die "package.json missing after asar extraction"

# ---------------------------------------------------------------------------
# 5. Assemble the FPK project.
# ---------------------------------------------------------------------------
log "Assembling FPK project"
PKG="$BUILD_DIR/pkg"
fresh_dir "$PKG"
mkdir -p "$PKG/app"
cp -a --no-preserve=timestamps "$ROOT/cmd" "$ROOT/config" "$ROOT/wizard" "$ROOT/manifest" \
      "$ROOT/ICON.PNG" "$ROOT/ICON_256.PNG" "$PKG/" 2>/dev/null || true
cp -a --no-preserve=timestamps "$ROOT/app/adapter" "$ROOT/app/ui" "$ROOT/app/config" "$PKG/app/" 2>/dev/null || true
cp -a --no-preserve=timestamps "$RUNTIME" "$PKG/app/runtime" 2>/dev/null || true

# fnOS expects lifecycle scripts to be world-executable (official packages ship
# cmd/* as 755).  Source files copied from /var/apps may be 700, which makes the
# App Center bail out before unpacking ("cannot install") and breaks the
# uninstall callback with ErrCodeUninstallCallbackException (10393).
chmod 755 "$PKG/cmd" "$PKG/config" 2>/dev/null || true
chmod 755 "$PKG/cmd"/* 2>/dev/null || true
chmod 644 "$PKG/config"/* "$PKG/wizard"/* "$PKG/manifest" "$PKG"/ICON*.PNG 2>/dev/null || true
chmod 755 "$PKG/wizard" 2>/dev/null || true
chmod 755 "$PKG/app/adapter" 2>/dev/null || true
chmod +x "$PKG/app/adapter"/* 2>/dev/null || true
# Normalise ownership so the archive does not carry uid/gid of the build host.
chown -R 0:0 "$PKG" 2>/dev/null || true

# fnpack 1.3.3 only accepts plain x.y.z (its advertised "-r" suffix is broken:
# even "5.11.8-r1" is rejected).  Use the three-part product version; the full
# official build number is kept in the changelog instead.
FPK_VERSION="$(python3 - "$VERSION" <<'PY'
import sys
print(".".join(sys.argv[1].split(".")[:3]))
PY
)"

python3 - "$PKG/manifest" "$VERSION" "$FPK_VERSION" <<'PY'
import re, sys
path, version, fpk_version = sys.argv[1], sys.argv[2], sys.argv[3]
with open(path, encoding="utf-8") as fh:
    text = fh.read()
text = re.sub(r"(?m)^version\s*=.*$", "version               = " + fpk_version, text)
text = re.sub(
    r"(?m)^changelog\s*=.*$",
    "changelog             = 基于官方 Linux 版 " + version + " 重新打包，保留飞牛适配层。",
    text,
)
# fnpack regenerates package metadata; a stale checksum from the old FPK can
# confuse the installer, so drop it and let the platform recompute it.
text = re.sub(r"(?m)^checksum\s*=.*\n?", "", text)
with open(path, "w", encoding="utf-8") as fh:
    fh.write(text)
PY

# ---------------------------------------------------------------------------
# 6. Build the unsigned FPK (manual install only, not submittable to the store).
# ---------------------------------------------------------------------------
log "Running fnpack build --nosign"
# fnpack copies the whole source tree into os.TempDir() before packing; on a
# small /tmp (or a container with a tiny tmpfs) this fails with ENOSPC.  Point
# it at a scratch directory with enough room.
export TMPDIR="$BUILD_DIR/tmp"
mkdir -p "$TMPDIR"
(
    cd "$PKG"
    "$FNPACK" build --nosign
)

FPK="$(find "$PKG" -maxdepth 1 -type f -name '*.fpk' -print -quit)"
[ -n "$FPK" ] || die "fnpack did not produce an .fpk"
OUT="$BUILD_DIR/WorkBuddy-fnOS-$FPK_VERSION.fpk"
mv "$FPK" "$OUT"

# fnpack on Windows does not preserve POSIX modes: cmd/* and adapter/* end up 0666
# and symlink targets are written with backslashes ("..\cli"), which makes the
# fnOS App Center refuse the package.  Detect and normalise when needed.
log "Normalising archive permissions/symlinks"
NEEDS_FIX="$(python3 - "$OUT" <<'PY'
import io, sys, tarfile
with tarfile.open(sys.argv[1], "r:gz") as tf:
    members = tf.getmembers()
    bad_mode = any(m.isfile() and m.name.startswith(("cmd/", "adapter/")) and not (m.mode & 0o111) for m in members)
    bad_link = any(m.issym() and "\\" in m.linkname for m in members)
print("1" if (bad_mode or bad_link) else "0")
PY
)"
if [ "$NEEDS_FIX" = "1" ]; then
    python3 "$ROOT/scripts/fix_fpk.py" "$OUT" "$OUT.fixed"
    mv -f "$OUT.fixed" "$OUT"
else
    echo "    archive already well-formed, nothing to fix"
fi

log "Built: $OUT ($(du -h "$OUT" | cut -f1))"
printf '%s\n' "$OUT"
