#!/usr/bin/env python3
"""Minimal Electron ASAR extractor for the WorkBuddy Linux package.

Usage:
    python3 extract_asar.py <app.asar> <app.asar.unpacked> <output_dir>

The fnOS port runs the daemon with the system Node.js, so the files that Electron
would normally read straight out of app.asar must be materialised on disk under
runtime/.  Files marked "unpacked" in the ASAR index are copied from the
app.asar.unpacked directory instead of the archive payload.
"""

import json
import os
import shutil
import struct
import sys


def read_header(path):
    with open(path, "rb") as fh:
        fh.read(4)  # pickle header size (always 4)
        header_size = struct.unpack("<I", fh.read(4))[0]
        fh.read(4)  # JSON string length
        json_size = struct.unpack("<I", fh.read(4))[0]
        header = json.loads(fh.read(json_size).decode("utf-8"))
    # Payload starts after the 16-byte prefix plus the padded header block.
    return header, 8 + header_size


def extract(header, data_start, asar_path, unpacked_dir, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    with open(asar_path, "rb") as src:
        def walk(node, rel):
            for name, child in node.get("files", {}).items():
                target = os.path.join(out_dir, rel, name)
                child_rel = os.path.join(rel, name)

                if isinstance(child.get("files"), dict):
                    os.makedirs(target, exist_ok=True)
                    walk(child, child_rel)
                    continue

                os.makedirs(os.path.dirname(target), exist_ok=True)

                if child.get("link"):
                    try:
                        os.symlink(child["link"], target)
                    except FileExistsError:
                        pass
                    continue

                # Native modules live next to the archive, not inside it.
                if child.get("unpacked"):
                    source = os.path.join(unpacked_dir, child_rel)
                    if os.path.isfile(source):
                        shutil.copy2(source, target)
                    continue

                offset = int(child.get("offset", 0))
                size = int(child.get("size", 0))
                src.seek(data_start + offset)
                with open(target, "wb") as dst:
                    remaining = size
                    while remaining > 0:
                        chunk = src.read(min(1 << 20, remaining))
                        if not chunk:
                            break
                        dst.write(chunk)
                        remaining -= len(chunk)

                mode = child.get("mode")
                if mode is not None:
                    try:
                        os.chmod(target, int(mode) & 0o7777)
                    except OSError:
                        pass

        walk(header, "")


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: extract_asar.py <app.asar> <app.asar.unpacked> <output_dir>")
    asar_path, unpacked_dir, out_dir = sys.argv[1:]
    if not os.path.isfile(asar_path):
        sys.exit(f"not found: {asar_path}")
    header, data_start = read_header(asar_path)
    extract(header, data_start, asar_path, unpacked_dir, out_dir)
    print(f"extracted ASAR to {out_dir}")


if __name__ == "__main__":
    main()
