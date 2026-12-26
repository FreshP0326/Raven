"""Split monolithic WOFF2 fonts into unicode-range subsets with 100% cmap coverage.

Usage:
  python -u scripts/split-fonts.py
"""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path
from typing import Iterable

from fontTools.subset import Options, Subsetter, save_font
from fontTools.ttLib import TTFont, woff2

ROOT = Path(__file__).resolve().parent.parent
CLIENT_DIR = ROOT / "src" / "client"
FONTS_DIR = CLIENT_DIR / "fonts"
SUBSETS_DIR = FONTS_DIR / "subsets"
FONTS_CSS = CLIENT_DIR / "fonts.css"

FONT_SPECS = [
    ("ZenMaruGothicSC-Medium.woff2", "zen-maru-medium", '"Zen Maru Gothic SC"', "500"),
    ("ZenMaruGothicSC-Bold.woff2", "zen-maru-bold", '"Zen Maru Gothic SC"', "700"),
    ("GalleryArtist.woff2", "gallery-artist", "GalleryArtist", None),
    ("GalleryTitle.woff2", "gallery-title", "GalleryTitle", None),
    ("GalleryDescription.woff2", "gallery-description", "GalleryDescription", None),
]

CHUNK_SIZE = 450

SELECTOR_RULES = """\
:where(h1:not(.folder-breadcrumb), h2:not(.font-preview-reading *, .font-preview-glyphs *),
       .creator-drawer h3, .quick-classify > header > strong,
       .online-gallery-title strong, .online-login header strong),
.folder-breadcrumb:not(.artist-name) .breadcrumb-root:not(.has-children) {
  font-family: GalleryTitle, var(--font-sans);
}

:where(.login-copy, .login-footnote, .login-recovery-note, .service-recovery-copy,
       .settings-section-description, .settings-row-copy p, .settings-placeholder-copy p,
       .thumbnail-settings-note, .sync-note,
       .shortcut-conflict-note, .security-notice, .import-drop-hint span,
       .creator-name p, .creator-note span, .creator-drawer p:not([role]),
       .subscription-policy p, .inspector-edit-section p),
.inspector-textarea, .creator-drawer textarea[name="note"] {
  font-family: GalleryDescription, var(--font-sans);
}

.artist-name {
  font-family: GalleryArtist, var(--font-sans);
}
"""


def collect_range(start: int, end: int) -> set[int]:
    return set(range(start, end + 1))


def collect_ui_chars() -> set[int]:
    chars: set[int] = set()
    exts = {".ts", ".tsx", ".html", ".css"}
    for path in CLIENT_DIR.rglob("*"):
        if not path.is_file():
            continue
        if FONTS_DIR in path.parents or path.suffix.lower() not in exts:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for ch in text:
            cp = ord(ch)
            if cp >= 0x80 and cp != 0xFEFF:
                chars.add(cp)
    return chars


def format_unicode_range(codepoints: Iterable[int]) -> str:
    sorted_cps = sorted(set(codepoints))
    if not sorted_cps:
        return ""
    ranges: list[str] = []
    start = prev = sorted_cps[0]
    for cp in sorted_cps[1:]:
        if cp == prev + 1:
            prev = cp
        else:
            ranges.append(f"U+{start:X}" if start == prev else f"U+{start:X}-{prev:X}")
            start = prev = cp
    ranges.append(f"U+{start:X}" if start == prev else f"U+{start:X}-{prev:X}")
    return ", ".join(ranges)


def partition_codepoints(orig_cps: set[int], ui_chars: set[int]) -> list[tuple[str, list[int]]]:
    latin_set = (
        collect_range(0x0020, 0x007E)
        | collect_range(0x00A0, 0x00FF)
        | collect_range(0x2000, 0x206F)
        | collect_range(0x2190, 0x21FF)
        | collect_range(0x25A0, 0x25FF)
        | collect_range(0x3000, 0x303F)
        | collect_range(0xFF00, 0xFFEF)
    )
    kana_set = collect_range(0x3040, 0x30FF) | collect_range(0x31F0, 0x31FF)

    used: set[int] = set()
    slices: list[tuple[str, list[int]]] = []

    def take(tag: str, cps: set[int]) -> None:
        picked = sorted((cps & orig_cps) - used)
        if picked:
            used.update(picked)
            slices.append((tag, picked))

    take("00", latin_set)
    take("01", ui_chars)
    take("02", kana_set)

    remaining = sorted(orig_cps - used)
    idx = 3
    for offset in range(0, len(remaining), CHUNK_SIZE):
        chunk = remaining[offset : offset + CHUNK_SIZE]
        used.update(chunk)
        slices.append((f"{idx:02d}", chunk))
        idx += 1

    assert used == orig_cps, f"Coverage mismatch: missing={len(orig_cps - used)}, extra={len(used - orig_cps)}"
    return slices


def _decompress_font(src_path: str, tmp_ttf_path: str) -> tuple[str, list[int], float]:
    t0 = time.perf_counter()
    woff2.decompress(src_path, tmp_ttf_path)
    font = TTFont(tmp_ttf_path, lazy=True, recalcBBoxes=False, recalcTimestamp=False)
    try:
        orig_cps = sorted(font.getBestCmap().keys())
    finally:
        font.close()
    return tmp_ttf_path, orig_cps, time.perf_counter() - t0


def _subset_slice(args: tuple[str, str, str, list[int], str]) -> tuple[str, str, int, int]:
    ttf_path, slug, tag, cps, out_path = args
    options = Options()
    options.flavor = "woff2"
    options.layout_features = ["*"]
    options.recalc_bounds = False
    options.recalc_timestamp = False

    font = TTFont(ttf_path, lazy=True, recalcBBoxes=False, recalcTimestamp=False)
    try:
        subsetter = Subsetter(options=options)
        subsetter.populate(unicodes=cps)
        subsetter.subset(font)
        emitted_cps = set(font.getBestCmap().keys())
        missing = set(cps) - emitted_cps
        if missing:
            raise RuntimeError(f"{slug} slice {tag} dropped {len(missing)} codepoints")
        save_font(font, out_path, options)
    finally:
        font.close()

    with open(out_path, "rb") as fh:
        magic = fh.read(4)
    if magic != b"wOF2":
        raise RuntimeError(f"{slug} slice {tag} wrote invalid WOFF2 header: {magic!r}")

    return slug, tag, len(cps), Path(out_path).stat().st_size


def main() -> int:
    start_all = time.perf_counter()
    ui_chars = collect_ui_chars()
    print(f"Collected {len(ui_chars)} unique non-ASCII UI codepoints from src/client", flush=True)

    for filename, *_ in FONT_SPECS:
        src_path = FONTS_DIR / filename
        if not src_path.exists():
            print(f"ERROR: Missing source font {src_path}", file=sys.stderr, flush=True)
            return 1

    if SUBSETS_DIR.exists():
        shutil.rmtree(SUBSETS_DIR)
    SUBSETS_DIR.mkdir(parents=True, exist_ok=True)

    tmp_dir = Path(tempfile.mkdtemp(prefix="split-fonts-"))
    try:
        # Phase 1: Decompress all WOFF2 source fonts in parallel to temp SFNT/TTF files.
        print(f"Phase 1: Decompressing {len(FONT_SPECS)} fonts in parallel...", flush=True)
        decompressed: dict[str, tuple[str, list[int]]] = {}
        with ProcessPoolExecutor(max_workers=len(FONT_SPECS)) as executor:
            future_to_spec = {}
            for filename, slug, _family, _weight in FONT_SPECS:
                src_path = str(FONTS_DIR / filename)
                tmp_ttf_path = str(tmp_dir / f"{slug}.ttf")
                future = executor.submit(_decompress_font, src_path, tmp_ttf_path)
                future_to_spec[future] = (filename, slug)

            for future in as_completed(future_to_spec):
                filename, slug = future_to_spec[future]
                tmp_ttf_path, orig_cps, elapsed = future.result()
                decompressed[slug] = (tmp_ttf_path, orig_cps)
                print(
                    f"  decompressed {filename}: {len(orig_cps)} cps in {elapsed:.1f}s",
                    flush=True,
                )

        # Phase 2: Partition and subset all slices across CPU cores in parallel.
        slices_by_slug: dict[str, list[tuple[str, list[int]]]] = {}
        jobs: list[tuple[str, str, str, list[int], str]] = []
        for _filename, slug, _family, _weight in FONT_SPECS:
            tmp_ttf_path, orig_cps = decompressed[slug]
            slices = partition_codepoints(set(orig_cps), ui_chars)
            slices_by_slug[slug] = slices
            out_dir = SUBSETS_DIR / slug
            out_dir.mkdir(parents=True, exist_ok=True)
            for tag, cps in slices:
                out_path = str(out_dir / f"{slug}-{tag}.woff2")
                jobs.append((tmp_ttf_path, slug, tag, cps, out_path))

        workers = min(12, os.cpu_count() or 4)
        print(
            f"Phase 2: Subsetting {len(jobs)} slices across {workers} workers...",
            flush=True,
        )
        t_phase2 = time.perf_counter()
        slice_sizes: dict[tuple[str, str], int] = {}
        completed = 0
        with ProcessPoolExecutor(max_workers=workers) as executor:
            futures = [executor.submit(_subset_slice, job) for job in jobs]
            for future in as_completed(futures):
                slug, tag, _count, size = future.result()
                slice_sizes[(slug, tag)] = size
                completed += 1
                if completed % 25 == 0 or completed == len(jobs):
                    print(
                        f"  progress: {completed}/{len(jobs)} slices ({time.perf_counter() - t_phase2:.1f}s)",
                        flush=True,
                    )

        # Phase 3: Verify 100% cmap coverage and emit fonts.css deterministically.
        css_header = [
            "/* Generated by scripts/split-fonts.py — unicode-range subsets with 100% cmap coverage. */",
            "/* Keep the same fallback chain for characters missing from a display face. */",
        ]
        face_blocks: list[str] = []
        total_orig = 0
        total_core = 0
        total_all_slices = 0

        for filename, slug, family, weight in FONT_SPECS:
            src_path = FONTS_DIR / filename
            orig_bytes = src_path.stat().st_size
            total_orig += orig_bytes

            _tmp_ttf_path, orig_cps_list = decompressed[slug]
            orig_cps = set(orig_cps_list)
            slices = slices_by_slug[slug]

            covered: set[int] = set()
            core_bytes = 0
            slug_bytes = 0

            for tag, cps in slices:
                out_name = f"{slug}-{tag}.woff2"
                sz = slice_sizes[(slug, tag)]
                covered.update(cps)
                slug_bytes += sz
                if tag in ("00", "01"):
                    core_bytes += sz

                weight_line = f"  font-weight: {weight};\n" if weight else ""
                face_blocks.append(
                    f"@font-face {{\n"
                    f"  font-family: {family};\n"
                    f"  src: url(\"./fonts/subsets/{slug}/{out_name}\") format(\"woff2\");\n"
                    f"{weight_line}"
                    f"  font-display: swap;\n"
                    f"  unicode-range: {format_unicode_range(cps)};\n"
                    f"}}"
                )

            assert covered == orig_cps, f"Final coverage check failed for {filename}"
            total_core += core_bytes
            total_all_slices += slug_bytes
            print(
                f"{filename}: {len(orig_cps)} cps -> {len(slices)} slices | "
                f"orig={orig_bytes/1024/1024:.2f}MB | core(00+01)={core_bytes/1024:.1f}KB | "
                f"all_slices={slug_bytes/1024/1024:.2f}MB | 100% coverage OK",
                flush=True,
            )

        css_text = (
            "\n".join(css_header)
            + "\n"
            + "\n".join(face_blocks)
            + "\n\n"
            + SELECTOR_RULES.rstrip("\n")
            + "\n"
        )
        FONTS_CSS.write_text(css_text, encoding="utf-8")

        core_blocks = [
            b for b in face_blocks
            if "zen-maru-medium-00.woff2" in b
            or "zen-maru-medium-01.woff2" in b
            or "zen-maru-medium-02.woff2" in b
            or "zen-maru-bold-00.woff2" in b
            or "zen-maru-bold-01.woff2" in b
            or "zen-maru-bold-02.woff2" in b
        ]
        ext_blocks = [b for b in face_blocks if b not in core_blocks]
        (CLIENT_DIR / "fonts-core.css").write_text(
            "/* Critical core Zen Maru Gothic SC (00/01/02) + display selector fallbacks. */\n"
            + "\n".join(core_blocks)
            + "\n\n"
            + SELECTOR_RULES.rstrip("\n")
            + "\n",
            encoding="utf-8",
        )
        for filename, artist in (("fonts-extended.css", False), ("fonts-artist.css", True)):
            blocks = [b for b in ext_blocks if ("GalleryArtist" in b) == artist]
            (CLIENT_DIR / filename).write_text("\n".join(blocks) + "\n", encoding="utf-8")

        print(
            f"TOTAL: orig={total_orig/1024/1024:.2f}MB | core(00+01)={total_core/1024:.1f}KB "
            f"({(1 - total_core / total_orig) * 100:.1f}% reduction on initial core) | "
            f"all_slices={total_all_slices/1024/1024:.2f}MB | "
            f"elapsed={time.perf_counter() - start_all:.1f}s",
            flush=True,
        )
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
