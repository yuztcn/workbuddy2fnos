#!/usr/bin/env python3
"""Portable deb payload extractor for Windows / minimal Linux hosts.

Usage:
    python3 unpack_deb.py <package.deb> <output_dir>

Only `opt/WorkBuddy/resources` is required by build.sh.  Using Python's lzma
and tarfile modules avoids a separate `ar` / `xz-utils` installation and skips
filenames that Windows cannot represent (e.g. terminfo control characters).
"""

import io
import lzma
import os
import sys
import tarfile

PREFIX = 'opt/WorkBuddy/resources/'


def main():
    if len(sys.argv) != 3:
        sys.exit('usage: unpack_deb.py <package.deb> <output_dir>')
    deb_path, out_dir = sys.argv[1:]
    out_dir = os.path.abspath(out_dir)
    os.makedirs(out_dir, exist_ok=True)

    with open(deb_path, 'rb') as fh:
        magic = fh.read(8)
        if magic != b'!<arch>\n':
            sys.exit('not an ar archive: ' + deb_path)
        payload = None
        while True:
            header = fh.read(60)
            if len(header) < 60:
                break
            name = header[:16].decode('ascii', 'replace').strip().rstrip('/')
            size = int(header[48:58].decode('ascii').strip())
            data = fh.read(size)
            if size % 2:
                fh.read(1)
            if name == 'data.tar.xz':
                payload = lzma.decompress(data)
                break
    if payload is None:
        sys.exit('data.tar.xz not found in deb')

    extracted = 0
    skipped = 0
    with tarfile.open(fileobj=io.BytesIO(payload), mode='r:') as tf:
        for member in tf:
            name = member.name[2:] if member.name.startswith('./') else member.name
            if not name.startswith(PREFIX):
                continue
            if any(ord(c) < 32 for c in name):
                skipped += 1
                continue
            member.name = name
            try:
                tf.extract(member, out_dir, filter='fully_trusted')
                extracted += 1
            except OSError:
                skipped += 1
    print('extracted {} files from {} (skipped {})'.format(extracted, PREFIX, skipped))


if __name__ == '__main__':
    main()
