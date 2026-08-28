#!/usr/bin/env python3
"""Fetch a small pre-trained 3DGS demo scene (no scene data is committed to git).

Sources are public demo splats in antimatter15 ".splat" format (32 bytes/splat:
pos f32x3, scale f32x3, rgba u8x4, quat u8x4 — SH degree 0 only), which is exactly
what the web demo streams. The native viewer reads both .splat and full .ply.

Usage:
  python assets/fetch_scene.py plush         # -> assets/scenes/plush.splat
  python assets/fetch_scene.py --list
"""

import argparse
import pathlib
import sys
import urllib.request

SCENES = {
    "plush": "https://huggingface.co/cakewalk/splat-data/resolve/main/plush.splat",
    "nike": "https://huggingface.co/cakewalk/splat-data/resolve/main/nike.splat",
    "train": "https://huggingface.co/cakewalk/splat-data/resolve/main/train.splat",
    "truck": "https://huggingface.co/cakewalk/splat-data/resolve/main/truck.splat",
}

OUT_DIR = pathlib.Path(__file__).parent / "scenes"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("scene", nargs="?", default="plush", choices=list(SCENES))
    ap.add_argument("--list", action="store_true")
    args = ap.parse_args()

    if args.list:
        for name, url in SCENES.items():
            print(f"{name:8s} {url}")
        return 0

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out = OUT_DIR / f"{args.scene}.splat"
    if out.exists():
        print(f"already present: {out}")
        return 0

    url = SCENES[args.scene]
    print(f"downloading {url} -> {out}")
    with urllib.request.urlopen(url) as resp, open(out, "wb") as f:
        total = 0
        while chunk := resp.read(1 << 20):
            f.write(chunk)
            total += len(chunk)
            print(f"\r  {total / 1e6:.1f} MB", end="", flush=True)
    print(f"\ndone: {out} ({out.stat().st_size / 1e6:.1f} MB, "
          f"{out.stat().st_size // 32} splats)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
