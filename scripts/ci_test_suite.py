#!/usr/bin/env python3
"""Automated CI test suite runner & before/after PR report generator for rustboyadvance-ng.

Pure Python 3 stdlib only (no external pip dependencies).

Uses 100% open-source licensed test assets for automated CI:
  - mGBA Test Suite (suite.gba, MPL-2.0): https://s3.amazonaws.com/mgba/suite-latest.zip
  - Cult-of-GBA Replacement BIOS (bios.bin, MIT):
    https://raw.githubusercontent.com/Cult-of-GBA/BIOS/61158c3ca38e5742425c65ae3d7080c02f59df57/bios.bin
  - jsmolka/gba-tests (MIT, submodule): external/gba-tests/
  - DenSinH/FuzzARM (GPL-3.0, pinned commit a675329cd5):
    https://github.com/DenSinH/FuzzARM

Excluded from automated CI download (unlicensed / all rights reserved):
  - armwrestler (no upstream license file; optional local --armwrestler)
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import io
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
import zlib
from pathlib import Path
from typing import Any

REPORT_MARKER = "<!-- rba-test-suite-report -->"

BIOS_COMMIT = "61158c3ca38e5742425c65ae3d7080c02f59df57"
BIOS_URL = f"https://raw.githubusercontent.com/Cult-of-GBA/BIOS/{BIOS_COMMIT}/bios.bin"
BIOS_EXPECTED_SIZE = 16384
BIOS_EXPECTED_SHA256 = "5b5178cb8bc10c2a95546c9a72cd59575120d2a3034e900fc772c38c48fc2dd9"

SUITE_ZIP_URL = "https://s3.amazonaws.com/mgba/suite-latest.zip"
USER_AGENT = "rustboyadvance-ng-ci-test-suite/1.0"

FUZZARM_REPO = "DenSinH/FuzzARM"
FUZZARM_COMMIT = "a675329cd57da48e3e406216ba2d79dd7e09ee20"
FUZZARM_LICENSE = "GPL-3.0"
FUZZARM_BASE_URL = f"https://raw.githubusercontent.com/{FUZZARM_REPO}/{FUZZARM_COMMIT}"

# DenSinH/FuzzARM pre-generated ROMs (10,000 randomized CPU tests each, GPL-3.0):
# (display_name, filename, expected_size, expected_sha256)
FUZZARM_ROMS: list[tuple[str, str, int, str]] = [
    (
        "ARM_DataProcessing",
        "ARM_DataProcessing.gba",
        203708,
        "c9b96170c8a511eb3bb8adcf42fbf39eb51be09bbe0470150a51224238ea2f64",
    ),
    (
        "ARM_Any",
        "ARM_Any.gba",
        203708,
        "5db4e020a61a0760043cb66b7149fa1777501080dbfc1b956c9600d44a4500f5",
    ),
    (
        "THUMB_DataProcessing",
        "THUMB_DataProcessing.gba",
        203708,
        "ad48a27d7a956f703a8813358f61de866b0e9a9988fb5603c7b2af91d38b0adc",
    ),
    (
        "THUMB_Any",
        "THUMB_Any.gba",
        203708,
        "c89d9e0894d9ef5af5de6bf7819b32383acad535ec5ab8c7e5b4f6278dff34f6",
    ),
    (
        "FuzzARM",
        "FuzzARM.gba",
        203708,
        "266e3d4f1dc231aadf9d296b13897cdc0de4c3cef73cf0c83806c0cef3422269",
    ),
]

FUZZARM_EWRAM_ADDR = 0x02000000
FUZZARM_EWRAM_LEN = 64
VALID_ONLY_SUITES = frozenset({"mgba", "video", "gba-tests", "fuzzarm", "nes", "local"})

# Menu order in mgba-emu/suite src/main.c:
# (menu_index, display_name, extra_frames_after_A)
MGBA_SUITES: list[tuple[int, str, int]] = [
    (0, "Memory", 600),
    (1, "I/O read", 300),
    (2, "Timing", 800),
    (3, "Timer count-up", 350),
    (4, "Timer IRQ", 350),
    (5, "Shifter", 300),
    (6, "Carry", 300),
    (7, "Multiply long", 300),
    (8, "BIOS math", 350),
    (9, "DMA", 700),
    (10, "SIO register R/W", 300),
    (11, "SIO timing", 300),
    (12, "Misc. edge case", 300),
]

VIDEO_MENU_INDEX = 13

# Submenu order in mgba-emu/suite src/video.c:
MGBA_VIDEO_SUBTESTS: list[tuple[int, str]] = [
    (0, "Basic Mode 3"),
    (1, "Basic Mode 4"),
    (2, "Degenerate OBJ transforms"),
    (3, "Layer toggle"),
    (4, "Layer toggle 2"),
    (5, "OAM Update Delay"),
    (6, "Window offscreen reset"),
]

# jsmolka/gba-tests ROMs:
# (display_name, relative_rom_path, result_register, optional_dump_mem_spec)
GBA_TESTS_ROMS: list[tuple[str, str, int, str | None]] = [
    ("arm", "arm/arm.gba", 12, None),
    ("thumb", "thumb/thumb.gba", 7, None),
    ("memory", "memory/memory.gba", 12, None),
    ("nes", "nes/nes.gba", 12, "0x06014000:0x800"),
    ("bios", "bios/bios.gba", 12, None),
    ("unsafe", "unsafe/unsafe.gba", 12, None),
    ("save/sram", "save/sram.gba", 12, None),
    ("save/flash64", "save/flash64.gba", 12, None),
    ("save/flash128", "save/flash128.gba", 12, None),
    ("save/none", "save/none.gba", 12, None),
]

GBA_TESTS_ARM_IDLE = 0xEAFFFFFE
GBA_TESTS_THUMB_IDLE = 0xE7FE

DISPLAY_WIDTH = 240
DISPLAY_HEIGHT = 160
TOTAL_PIXELS = DISPLAY_WIDTH * DISPLAY_HEIGHT
SUBPROCESS_TIMEOUT_SECS = 60


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def download_bytes(url: str, timeout: int = 30) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def validate_gba_rom(data: bytes) -> bool:
    if len(data) < 0xC0:
        return False
    # GBA header complement check over bytes 0xA0..0xBC
    chk = 0
    for b in data[0xA0:0xBD]:
        chk = (chk - b) & 0xFF
    chk = (chk - 0x19) & 0xFF
    return chk == data[0xBD]


def download_assets(assets_dir: Path) -> dict[str, str]:
    assets_dir.mkdir(parents=True, exist_ok=True)
    bios_path = assets_dir / "bios.bin"
    suite_path = assets_dir / "suite.gba"

    # 1. Cult-of-GBA open-source MIT BIOS (pinned by commit + SHA-256)
    need_bios = True
    if bios_path.is_file() and bios_path.stat().st_size == BIOS_EXPECTED_SIZE:
        if sha256_file(bios_path) == BIOS_EXPECTED_SHA256:
            need_bios = False

    if need_bios:
        print(f"Downloading Cult-of-GBA/BIOS ({BIOS_COMMIT[:10]}) -> {bios_path}", flush=True)
        bios_bytes = download_bytes(BIOS_URL)
        actual_sha = hashlib.sha256(bios_bytes).hexdigest()
        if len(bios_bytes) != BIOS_EXPECTED_SIZE or actual_sha != BIOS_EXPECTED_SHA256:
            raise RuntimeError(
                f"BIOS integrity mismatch: size={len(bios_bytes)} sha256={actual_sha}"
            )
        tmp = bios_path.with_suffix(".bin.tmp")
        tmp.write_bytes(bios_bytes)
        tmp.replace(bios_path)
    else:
        print(f"Using cached Cult-of-GBA/BIOS -> {bios_path}", flush=True)

    # 2. mGBA Test Suite (MPL-2.0)
    need_suite = True
    if suite_path.is_file() and validate_gba_rom(suite_path.read_bytes()):
        need_suite = False

    if need_suite:
        print(f"Downloading mGBA Test Suite -> {suite_path}", flush=True)
        zip_bytes = download_bytes(SUITE_ZIP_URL)
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
            suite_member = None
            for name in zf.namelist():
                if name.endswith("suite.gba"):
                    suite_member = name
                    break
            if suite_member is None:
                raise RuntimeError("suite.gba not found in downloaded archive")
            rom_bytes = zf.read(suite_member)
        if not validate_gba_rom(rom_bytes):
            raise RuntimeError("Downloaded suite.gba failed GBA header checksum validation")
        tmp = suite_path.with_suffix(".gba.tmp")
        tmp.write_bytes(rom_bytes)
        tmp.replace(suite_path)
    else:
        print(f"Using cached mGBA Test Suite -> {suite_path}", flush=True)

    # 3. DenSinH/FuzzARM (GPL-3.0, pinned by commit + per-ROM SHA-256)
    fuzzarm_dir = assets_dir / "fuzzarm"
    fuzzarm_dir.mkdir(parents=True, exist_ok=True)
    fuzzarm_info: dict[str, dict[str, str]] = {}

    for display_name, filename, expected_size, expected_sha in FUZZARM_ROMS:
        rom_path = fuzzarm_dir / filename
        need_rom = True
        if rom_path.is_file() and rom_path.stat().st_size == expected_size:
            if sha256_file(rom_path) == expected_sha:
                need_rom = False

        if need_rom:
            url = f"{FUZZARM_BASE_URL}/{filename}"
            print(
                f"Downloading {FUZZARM_REPO} ({FUZZARM_COMMIT[:10]}) {filename} -> {rom_path}",
                flush=True,
            )
            rom_bytes = download_bytes(url)
            actual_sha = hashlib.sha256(rom_bytes).hexdigest()
            if len(rom_bytes) != expected_size or actual_sha != expected_sha:
                raise RuntimeError(
                    f"FuzzARM {filename} integrity mismatch: "
                    f"size={len(rom_bytes)} (expected {expected_size}) "
                    f"sha256={actual_sha} (expected {expected_sha})"
                )
            if not validate_gba_rom(rom_bytes):
                raise RuntimeError(f"Downloaded {filename} failed GBA header checksum validation")
            tmp = rom_path.with_suffix(".gba.tmp")
            tmp.write_bytes(rom_bytes)
            tmp.replace(rom_path)
        else:
            print(f"Using cached FuzzARM {filename} -> {rom_path}", flush=True)

        fuzzarm_info[display_name] = {
            "path": str(rom_path),
            "sha256": sha256_file(rom_path),
        }

    return {
        "bios": str(bios_path),
        "bios_sha256": sha256_file(bios_path),
        "suite": str(suite_path),
        "suite_sha256": sha256_file(suite_path),
        "fuzzarm_dir": str(fuzzarm_dir),
        "fuzzarm_commit": FUZZARM_COMMIT,
        "fuzzarm_license": FUZZARM_LICENSE,
        "fuzzarm": fuzzarm_info,
    }


def read_png_rgb(path: Path) -> tuple[int, int, bytes]:
    """Decode an 8-bit RGB24 non-interlaced PNG using Python stdlib only."""
    data = path.read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"Not a PNG file: {path}")

    pos = 8
    width = height = 0
    idat = bytearray()
    while pos + 8 <= len(data):
        length, ctype = struct.unpack(">I4s", data[pos : pos + 8])
        cdata = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            width, height, bit_depth, color_type, comp, flt, interlace = struct.unpack(
                ">IIBBBBB", cdata
            )
            if bit_depth != 8 or color_type != 2 or comp != 0 or flt != 0 or interlace != 0:
                raise ValueError(
                    f"Unsupported PNG format in {path}: "
                    f"bd={bit_depth} ct={color_type} interlace={interlace}"
                )
        elif ctype == b"IDAT":
            idat.extend(cdata)
        elif ctype == b"IEND":
            break

    raw = zlib.decompress(bytes(idat))
    bpp = 3
    row_bytes = width * bpp
    expected_len = height * (row_bytes + 1)
    if len(raw) != expected_len:
        raise ValueError(f"Unexpected PNG decompressed size: {len(raw)} != {expected_len}")

    out = bytearray(height * row_bytes)
    prev_row = bytearray(row_bytes)
    for y in range(height):
        row_start = y * (row_bytes + 1)
        filt = raw[row_start]
        scan = raw[row_start + 1 : row_start + 1 + row_bytes]
        if filt == 0:
            cur = bytearray(scan)
        elif filt == 1:
            cur = bytearray(row_bytes)
            for i in range(row_bytes):
                left = cur[i - bpp] if i >= bpp else 0
                cur[i] = (scan[i] + left) & 0xFF
        elif filt == 2:
            cur = bytearray((scan[i] + prev_row[i]) & 0xFF for i in range(row_bytes))
        elif filt == 3:
            cur = bytearray(row_bytes)
            for i in range(row_bytes):
                left = cur[i - bpp] if i >= bpp else 0
                up = prev_row[i]
                cur[i] = (scan[i] + ((left + up) >> 1)) & 0xFF
        elif filt == 4:
            cur = bytearray(row_bytes)
            for i in range(row_bytes):
                a = cur[i - bpp] if i >= bpp else 0
                b = prev_row[i]
                c = prev_row[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                cur[i] = (scan[i] + pr) & 0xFF
        else:
            raise ValueError(f"Unsupported PNG filter type {filt}")
        out[y * row_bytes : (y + 1) * row_bytes] = cur
        prev_row = cur

    return width, height, bytes(out)


def extract_panic_summary(stdout: str, stderr: str) -> str:
    lines = (stdout + "\n" + stderr).splitlines()
    picked: list[str] = []
    for line in lines:
        if "=== PANIC" in line or line.startswith("payload:") or "panicked at" in line:
            picked.append(line.strip())
    if picked:
        return " | ".join(picked[:2])[:240]
    non_empty = [l.strip() for l in lines if l.strip()]
    return (non_empty[-1] if non_empty else "non-zero exit")[:240]


def decode_vram_score(stdout: str) -> tuple[int, int] | None:
    """Fallback parser: decode mGBA suite VRAM text row 1 for 'passed/total'."""
    raw = bytearray()
    for line in stdout.splitlines():
        m = re.match(r"^0x[0-9a-fA-F]+:\s+((?:[0-9a-fA-F]{2}\s+)+)", line)
        if m:
            for b in m.group(1).split():
                raw.append(int(b, 16))
    if len(raw) < 128:
        return None
    # Row 1 starts at byte offset 64 (32 tiles * 2 bytes/tile)
    chars = []
    for col in range(32):
        off = 64 + col * 2
        tile = (raw[off] | (raw[off + 1] << 8)) & 0x3FF
        chars.append(chr(tile + 0x20) if tile < 96 else " ")
    row1 = "".join(chars)
    m = re.search(r"(\d+)\s*/\s*(\d+)", row1)
    if m:
        return int(m.group(1)), int(m.group(2))
    return None


def build_menu_inputs(menu_index: int) -> tuple[str, int]:
    events: list[str] = []
    f = 10
    for _ in range(menu_index):
        events.append(f"{f}-{f + 2}:DOWN")
        f += 6
    events.append(f"{f}-{f + 2}:A")
    return ",".join(events), f + 2


def run_mgba_suite(
    inspect_bin: Path,
    bios_path: Path,
    suite_path: Path,
    menu_index: int,
    name: str,
    extra_frames: int,
) -> tuple[str, dict[str, Any]]:
    input_spec, press_end = build_menu_inputs(menu_index)

    for attempt_mult in (1, 2):
        total_frames = press_end + extra_frames * attempt_mult
        cmd = [
            str(inspect_bin),
            "--bios",
            str(bios_path),
            "--rom",
            str(suite_path),
            "--skip-bios",
            "--frames",
            str(total_frames),
            "--summary-every",
            "0",
            "--capture-mgba-log",
            "--dump-mem",
            "0x06000800:128",
            "--input",
            input_spec,
        ]
        t0 = time.perf_counter()
        try:
            res = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=SUBPROCESS_TIMEOUT_SECS,
            )
        except subprocess.TimeoutExpired:
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
            return name, {
                "status": "timeout",
                "passed": 0,
                "total": 0,
                "elapsed_ms": elapsed_ms,
                "error": f"subprocess timed out after {SUBPROCESS_TIMEOUT_SECS}s",
            }

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)

        if res.returncode != 0:
            return name, {
                "status": "panic",
                "passed": 0,
                "total": 0,
                "returncode": res.returncode,
                "elapsed_ms": elapsed_ms,
                "error": extract_panic_summary(res.stdout, res.stderr),
            }

        end_matches = re.findall(r"\[mGBA:DEBUG\]\s+END:\s*(\d+)\s*/\s*(\d+)", res.stdout)
        if end_matches:
            passed_s, total_s = end_matches[-1]
            return name, {
                "status": "ok",
                "passed": int(passed_s),
                "total": int(total_s),
                "elapsed_ms": elapsed_ms,
            }

        vram_score = decode_vram_score(res.stdout)
        if vram_score is not None:
            return name, {
                "status": "ok",
                "passed": vram_score[0],
                "total": vram_score[1],
                "elapsed_ms": elapsed_ms,
            }

    return name, {
        "status": "timeout",
        "passed": 0,
        "total": 0,
        "elapsed_ms": elapsed_ms,
        "error": f"suite did not complete within {press_end + extra_frames * 2} frames",
    }


def run_mgba_video_subtest(
    inspect_bin: Path,
    bios_path: Path,
    suite_path: Path,
    sub_index: int,
    name: str,
) -> tuple[str, dict[str, Any]]:
    events: list[str] = []
    f = 10
    for _ in range(VIDEO_MENU_INDEX):
        events.append(f"{f}-{f + 2}:DOWN")
        f += 6
    events.append(f"{f}-{f + 2}:A")
    f += 12
    for _ in range(sub_index):
        events.append(f"{f}-{f + 2}:DOWN")
        f += 6
    events.append(f"{f}-{f + 2}:A")
    f += 15
    # Hide the OAM[0] "Actual"/"Expected" overlay badge for a pure pixel comparison.
    events.append(f"{f}-{f + 2}:START")
    f += 15
    f_actual = f
    f += 5
    events.append(f"{f}-{f + 2}:RIGHT")
    f += 15
    f_expected = f
    total_frames = f + 4

    with tempfile.TemporaryDirectory(prefix="rba-vid-") as tmpdir:
        out_dir = Path(tmpdir)
        cmd = [
            str(inspect_bin),
            "--bios",
            str(bios_path),
            "--rom",
            str(suite_path),
            "--skip-bios",
            "--frames",
            str(total_frames),
            "--summary-every",
            "0",
            "--out-dir",
            str(out_dir),
            "--dump-frames",
            f"{f_actual},{f_expected}",
            "--input",
            ",".join(events),
        ]
        t0 = time.perf_counter()
        try:
            res = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=SUBPROCESS_TIMEOUT_SECS,
            )
        except subprocess.TimeoutExpired:
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
            return name, {
                "status": "timeout",
                "diff_pixels": None,
                "total_pixels": TOTAL_PIXELS,
                "exact_match": False,
                "elapsed_ms": elapsed_ms,
                "error": f"subprocess timed out after {SUBPROCESS_TIMEOUT_SECS}s",
            }

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        if res.returncode != 0:
            return name, {
                "status": "panic",
                "diff_pixels": None,
                "total_pixels": TOTAL_PIXELS,
                "exact_match": False,
                "returncode": res.returncode,
                "elapsed_ms": elapsed_ms,
                "error": extract_panic_summary(res.stdout, res.stderr),
            }

        actual_png = out_dir / f"frame_{f_actual:04d}.png"
        expected_png = out_dir / f"frame_{f_expected:04d}.png"
        if not actual_png.is_file() or not expected_png.is_file():
            return name, {
                "status": "error",
                "diff_pixels": None,
                "total_pixels": TOTAL_PIXELS,
                "exact_match": False,
                "elapsed_ms": elapsed_ms,
                "error": "missing dumped PNG frame(s)",
            }

        w1, h1, p_act = read_png_rgb(actual_png)
        w2, h2, p_exp = read_png_rgb(expected_png)
        if (w1, h1) != (w2, h2):
            return name, {
                "status": "error",
                "diff_pixels": None,
                "total_pixels": TOTAL_PIXELS,
                "exact_match": False,
                "elapsed_ms": elapsed_ms,
                "error": f"dimension mismatch {w1}x{h1} vs {w2}x{h2}",
            }

        total_px = w1 * h1
        if p_act == p_exp:
            diff_px = 0
        else:
            diff_px = sum(
                1 for i in range(0, len(p_act), 3) if p_act[i : i + 3] != p_exp[i : i + 3]
            )

        return name, {
            "status": "ok",
            "diff_pixels": diff_px,
            "total_pixels": total_px,
            "exact_match": diff_px == 0,
            "elapsed_ms": elapsed_ms,
        }


def gba_test_section(name: str, test_num: int) -> str | None:
    if test_num <= 0:
        return None
    if name == "arm":
        if test_num < 50:
            return "conditions"
        if test_num < 100:
            return "branches"
        if test_num < 150:
            return "flags"
        if test_num < 200:
            return "shifts"
        if test_num < 250:
            return "data_processing"
        if test_num < 300:
            return "psr_transfer"
        if test_num < 350:
            return "multiply"
        if test_num < 400:
            return "single_transfer"
        if test_num < 450:
            return "halfword_transfer"
        if test_num < 500:
            return "data_swap"
        return "block_transfer"
    if name == "thumb":
        if test_num < 50:
            return "logical"
        if test_num < 100:
            return "shifts"
        if test_num < 150:
            return "arithmetic"
        if test_num < 200:
            return "branches"
        return "memory"
    if name == "memory":
        return "mirrors" if test_num < 50 else "video_strb"
    return None


def parse_hex_dump_map(stdout: str) -> dict[int, int]:
    """Parse `--dump-mem` hex dump lines into an address -> byte dictionary."""
    mem: dict[int, int] = {}
    for line in stdout.splitlines():
        m = re.match(r"^0x([0-9a-fA-F]+):\s+((?:[0-9a-fA-F]{2}\s+)+)\|", line)
        if not m:
            continue
        addr = int(m.group(1), 16)
        for i, tok in enumerate(m.group(2).split()):
            mem[addr + i] = int(tok, 16)
    return mem


def check_gba_test_idle(
    exec_pc: int,
    in_thumb: bool,
    rom_bytes: bytes,
    dumped_mem: dict[int, int],
) -> bool:
    """Verify the opcode at exec_pc is the self-branch idle loop (ARM or Thumb)."""
    width = 2 if in_thumb else 4
    expected = GBA_TESTS_THUMB_IDLE if in_thumb else GBA_TESTS_ARM_IDLE

    if 0x08000000 <= exec_pc and (exec_pc - 0x08000000 + width) <= len(rom_bytes):
        off = exec_pc - 0x08000000
        raw = rom_bytes[off : off + width]
        opcode = int.from_bytes(raw, "little")
        return opcode == expected

    if all((exec_pc + i) in dumped_mem for i in range(width)):
        raw = bytes(dumped_mem[exec_pc + i] for i in range(width))
        opcode = int.from_bytes(raw, "little")
        return opcode == expected

    return False


def run_gba_test_rom(
    inspect_bin: Path,
    bios_path: Path,
    rom_path: Path,
    name: str,
    result_reg: int,
    dump_mem_spec: str | None,
) -> tuple[str, dict[str, Any]]:
    if not rom_path.is_file():
        return name, {
            "status": "error",
            "passed": False,
            "failed_test": None,
            "section": None,
            "elapsed_ms": 0.0,
            "error": f"ROM not found: {rom_path}",
        }

    rom_bytes = rom_path.read_bytes()
    last_exec_pc: int | None = None
    elapsed_ms = 0.0

    for frames in (60, 300):
        cmd = [
            str(inspect_bin),
            "--bios",
            str(bios_path),
            "--rom",
            str(rom_path),
            "--skip-bios",
            "--frames",
            str(frames),
            "--summary-every",
            "0",
            "--dump-state",
        ]
        if dump_mem_spec:
            cmd.extend(["--dump-mem", dump_mem_spec])

        t0 = time.perf_counter()
        try:
            res = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=SUBPROCESS_TIMEOUT_SECS,
            )
        except subprocess.TimeoutExpired:
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
            return name, {
                "status": "timeout",
                "passed": False,
                "failed_test": None,
                "section": None,
                "elapsed_ms": elapsed_ms,
                "error": f"subprocess timed out after {SUBPROCESS_TIMEOUT_SECS}s",
            }

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        if res.returncode != 0:
            return name, {
                "status": "panic",
                "passed": False,
                "failed_test": None,
                "section": None,
                "returncode": res.returncode,
                "elapsed_ms": elapsed_ms,
                "error": extract_panic_summary(res.stdout, res.stderr),
            }

        m_exec = re.search(r"\(exec=0x([0-9a-fA-F]{8})\)", res.stdout)
        m_thumb = re.search(r"\bthumb=([01])\b", res.stdout)
        m_reg = re.search(rf"\br{result_reg}=([0-9a-fA-F]{{8}})\b", res.stdout)
        if not (m_exec and m_thumb and m_reg):
            return name, {
                "status": "error",
                "passed": False,
                "failed_test": None,
                "section": None,
                "elapsed_ms": elapsed_ms,
                "error": "could not parse CPU state from gba-inspect output",
            }

        exec_pc = int(m_exec.group(1), 16)
        last_exec_pc = exec_pc
        in_thumb = m_thumb.group(1) == "1"
        dumped_mem = parse_hex_dump_map(res.stdout) if dump_mem_spec else {}

        if check_gba_test_idle(exec_pc, in_thumb, rom_bytes, dumped_mem):
            failed_test = int(m_reg.group(1), 16)
            return name, {
                "status": "ok",
                "passed": failed_test == 0,
                "failed_test": failed_test,
                "section": gba_test_section(name, failed_test),
                "elapsed_ms": elapsed_ms,
            }

    pc_str = f"0x{last_exec_pc:08x}" if last_exec_pc is not None else "unknown"
    return name, {
        "status": "timeout",
        "passed": False,
        "failed_test": None,
        "section": None,
        "elapsed_ms": elapsed_ms,
        "error": f"did not reach idle loop within 300 frames (exec={pc_str})",
    }


def parse_fuzzarm_ewram(dumped_mem: dict[int, int]) -> dict[str, Any] | None:
    """Parse DenSinH/FuzzARM's 64-byte eWRAM error dump at 0x02000000.

    Layout from DenSinH/FuzzARM `asm/run_tests.asm`:
      0x00..0x04: b'AAAA' (ARM) or b'TTTT' (THUMB); b'\\x00\\x00\\x00\\x00' if no failure
      0x04..0x10: 12-byte ASCII opcode + shift/load-store name (space padded)
      0x10..0x20: initial r0, r1, r2, CPSR (u32 LE)
      0x20..0x30: got r3, r4, 0, CPSR (u32 LE)
      0x30..0x40: expected r3, r4, 0, CPSR (u32 LE)
    """
    if not all((FUZZARM_EWRAM_ADDR + i) in dumped_mem for i in range(FUZZARM_EWRAM_LEN)):
        return None
    raw = bytes(dumped_mem[FUZZARM_EWRAM_ADDR + i] for i in range(FUZZARM_EWRAM_LEN))
    hdr = raw[:4]
    if hdr == b"\x00\x00\x00\x00":
        return {"failed": False}
    if hdr not in (b"AAAA", b"TTTT"):
        return None

    mode = "ARM" if hdr == b"AAAA" else "THUMB"
    opcode = " ".join(raw[4:16].decode("ascii", errors="replace").split())
    words = struct.unpack("<12I", raw[16:64])
    init_r0, init_r1, init_r2, init_cpsr = words[0:4]
    got_r3, got_r4, _, got_cpsr = words[4:8]
    exp_r3, exp_r4, _, exp_cpsr = words[8:12]

    diffs: list[str] = []
    if got_r3 != exp_r3:
        diffs.append(f"r3 0x{got_r3:08x}!=0x{exp_r3:08x}")
    if got_r4 != exp_r4:
        diffs.append(f"r4 0x{got_r4:08x}!=0x{exp_r4:08x}")
    if got_cpsr != exp_cpsr:
        diffs.append(f"CPSR 0x{got_cpsr:08x}!=0x{exp_cpsr:08x}")

    diff_suffix = f" ({', '.join(diffs)})" if diffs else ""
    return {
        "failed": True,
        "mode": mode,
        "opcode": opcode,
        "summary": f"{mode} {opcode}{diff_suffix}",
        "input": {
            "r0": f"0x{init_r0:08x}",
            "r1": f"0x{init_r1:08x}",
            "r2": f"0x{init_r2:08x}",
            "cpsr": f"0x{init_cpsr:08x}",
        },
        "got": {
            "r3": f"0x{got_r3:08x}",
            "r4": f"0x{got_r4:08x}",
            "cpsr": f"0x{got_cpsr:08x}",
        },
        "expected": {
            "r3": f"0x{exp_r3:08x}",
            "r4": f"0x{exp_r4:08x}",
            "cpsr": f"0x{exp_cpsr:08x}",
        },
    }


def run_fuzzarm_rom(
    inspect_bin: Path,
    bios_path: Path,
    rom_path: Path,
    name: str,
) -> tuple[str, dict[str, Any]]:
    if not rom_path.is_file():
        return name, {
            "status": "error",
            "passed": False,
            "failed_mode": None,
            "failed_opcode": None,
            "failure_summary": None,
            "failure_detail": None,
            "elapsed_ms": 0.0,
            "error": f"ROM not found: {rom_path}",
        }

    rom_bytes = rom_path.read_bytes()
    last_exec_pc: int | None = None
    elapsed_ms = 0.0

    for frames in (1000, 2000):
        cmd = [
            str(inspect_bin),
            "--bios",
            str(bios_path),
            "--rom",
            str(rom_path),
            "--skip-bios",
            "--frames",
            str(frames),
            "--summary-every",
            "0",
            "--dump-state",
            "--dump-mem",
            f"0x{FUZZARM_EWRAM_ADDR:08x}:{FUZZARM_EWRAM_LEN}",
        ]
        t0 = time.perf_counter()
        try:
            res = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=SUBPROCESS_TIMEOUT_SECS,
            )
        except subprocess.TimeoutExpired:
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
            return name, {
                "status": "timeout",
                "passed": False,
                "failed_mode": None,
                "failed_opcode": None,
                "failure_summary": None,
                "failure_detail": None,
                "elapsed_ms": elapsed_ms,
                "error": f"subprocess timed out after {SUBPROCESS_TIMEOUT_SECS}s",
            }

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        if res.returncode != 0:
            return name, {
                "status": "panic",
                "passed": False,
                "failed_mode": None,
                "failed_opcode": None,
                "failure_summary": None,
                "failure_detail": None,
                "returncode": res.returncode,
                "elapsed_ms": elapsed_ms,
                "error": extract_panic_summary(res.stdout, res.stderr),
            }

        m_exec = re.search(r"\(exec=0x([0-9a-fA-F]{8})\)", res.stdout)
        m_thumb = re.search(r"\bthumb=([01])\b", res.stdout)
        if not (m_exec and m_thumb):
            return name, {
                "status": "error",
                "passed": False,
                "failed_mode": None,
                "failed_opcode": None,
                "failure_summary": None,
                "failure_detail": None,
                "elapsed_ms": elapsed_ms,
                "error": "could not parse CPU state from gba-inspect output",
            }

        exec_pc = int(m_exec.group(1), 16)
        last_exec_pc = exec_pc
        in_thumb = m_thumb.group(1) == "1"
        dumped_mem = parse_hex_dump_map(res.stdout)
        ewram = parse_fuzzarm_ewram(dumped_mem)

        if ewram is not None and ewram.get("failed"):
            return name, {
                "status": "ok",
                "passed": False,
                "failed_mode": ewram["mode"],
                "failed_opcode": ewram["opcode"],
                "failure_summary": ewram["summary"],
                "failure_detail": {
                    "input": ewram["input"],
                    "got": ewram["got"],
                    "expected": ewram["expected"],
                },
                "elapsed_ms": elapsed_ms,
            }

        if (
            ewram is not None
            and not ewram.get("failed")
            and not in_thumb
            and check_gba_test_idle(exec_pc, False, rom_bytes, {})
        ):
            return name, {
                "status": "ok",
                "passed": True,
                "failed_mode": None,
                "failed_opcode": None,
                "failure_summary": None,
                "failure_detail": None,
                "elapsed_ms": elapsed_ms,
            }

    pc_str = f"0x{last_exec_pc:08x}" if last_exec_pc is not None else "unknown"
    return name, {
        "status": "timeout",
        "passed": False,
        "failed_mode": None,
        "failed_opcode": None,
        "failure_summary": None,
        "failure_detail": None,
        "elapsed_ms": elapsed_ms,
        "error": f"did not finish 10,000 tests within 2000 frames (exec={pc_str})",
    }


def run_local_rom_check(
    inspect_bin: Path,
    bios_path: Path,
    rom_path: Path,
    name: str,
    frames: int = 300,
) -> tuple[str, dict[str, Any]]:
    """Run a user-supplied local ROM (e.g. --armwrestler) headlessly.

    Contains no unlicensed URLs or hashes; only executes when the user explicitly
    provides a local ROM path.
    """
    if not rom_path.is_file():
        return name, {
            "status": "error",
            "frames": frames,
            "elapsed_ms": 0.0,
            "error": f"ROM not found: {rom_path}",
        }
    rom_bytes = rom_path.read_bytes()
    if not validate_gba_rom(rom_bytes):
        return name, {
            "status": "error",
            "frames": frames,
            "elapsed_ms": 0.0,
            "error": "file failed GBA header checksum validation",
        }

    cmd = [
        str(inspect_bin),
        "--bios",
        str(bios_path),
        "--rom",
        str(rom_path),
        "--skip-bios",
        "--frames",
        str(frames),
        "--summary-every",
        "0",
        "--dump-state",
        "--capture-mgba-log",
    ]
    t0 = time.perf_counter()
    try:
        res = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=SUBPROCESS_TIMEOUT_SECS,
        )
    except subprocess.TimeoutExpired:
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        return name, {
            "status": "timeout",
            "frames": frames,
            "elapsed_ms": elapsed_ms,
            "error": f"subprocess timed out after {SUBPROCESS_TIMEOUT_SECS}s",
        }

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    if res.returncode != 0:
        return name, {
            "status": "panic",
            "frames": frames,
            "returncode": res.returncode,
            "elapsed_ms": elapsed_ms,
            "error": extract_panic_summary(res.stdout, res.stderr),
        }

    m_exec = re.search(r"\(exec=0x([0-9a-fA-F]{8})\)", res.stdout)
    m_sha = re.search(r"FRAMEBUFFER_SHA256=([0-9a-fA-F]{64})", res.stdout)
    m_nb = re.search(r"nonblack=([0-9.]+)%", res.stdout)
    mgba_logs = [
        line.strip()
        for line in res.stdout.splitlines()
        if line.strip().startswith("[mGBA:")
    ]
    return name, {
        "status": "ok",
        "frames": frames,
        "exec_pc": f"0x{m_exec.group(1).lower()}" if m_exec else None,
        "framebuffer_sha256": m_sha.group(1).lower() if m_sha else None,
        "nonblack_pct": float(m_nb.group(1)) if m_nb else None,
        "mgba_log_lines": mgba_logs[:20],
        "elapsed_ms": elapsed_ms,
    }


def run_nes_benchmark(
    inspect_bin: Path,
    bios_path: Path,
    nes_rom: Path,
    frames: int,
) -> dict[str, Any]:
    cmd = [
        str(inspect_bin),
        "--bios",
        str(bios_path),
        "--rom",
        str(nes_rom),
        "--skip-bios",
        "--frames",
        str(frames),
        "--summary-every",
        str(frames),
    ]
    t0 = time.perf_counter()
    try:
        res = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=SUBPROCESS_TIMEOUT_SECS,
        )
    except subprocess.TimeoutExpired:
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        return {
            "status": "timeout",
            "frames": frames,
            "elapsed_ms": elapsed_ms,
            "fps": 0.0,
            "hash": None,
            "error": f"subprocess timed out after {SUBPROCESS_TIMEOUT_SECS}s",
        }

    elapsed_s = max(time.perf_counter() - t0, 1e-6)
    elapsed_ms = round(elapsed_s * 1000.0, 1)
    if res.returncode != 0:
        return {
            "status": "panic",
            "frames": frames,
            "elapsed_ms": elapsed_ms,
            "fps": 0.0,
            "hash": None,
            "returncode": res.returncode,
            "error": extract_panic_summary(res.stdout, res.stderr),
        }

    m_hash = re.search(r"hash=([0-9a-fA-F]{8})", res.stdout)
    return {
        "status": "ok",
        "frames": frames,
        "elapsed_ms": elapsed_ms,
        "fps": round(frames / elapsed_s, 1),
        "hash": m_hash.group(1).lower() if m_hash else None,
    }


def parse_cargo_test_output(text: str) -> dict[str, Any]:
    """Parse standard cargo test output into section-level pass/fail/ignored counts."""
    sections: list[dict[str, Any]] = []
    current_kind = "unknown"
    current_target = "unknown"

    running_re = re.compile(r"^\s*Running\s+(?:unittests\s+)?([^\s(]+)")
    doctest_re = re.compile(r"^\s*Doc-tests\s+(\S+)")
    result_re = re.compile(
        r"test result:\s+(\w+)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;"
    )

    for line in text.splitlines():
        m_run = running_re.match(line)
        if m_run:
            target = m_run.group(1).replace("\\", "/")
            current_target = target
            if "unittests" in line or target.startswith("src/"):
                current_kind = "unit"
            elif target.startswith("tests/"):
                current_kind = "integration"
            else:
                current_kind = "other"
            continue

        m_doc = doctest_re.match(line)
        if m_doc:
            current_kind = "doctest"
            current_target = m_doc.group(1)
            continue

        m_res = result_re.search(line)
        if m_res:
            sections.append(
                {
                    "kind": current_kind,
                    "target": current_target,
                    "ok": m_res.group(1) == "ok",
                    "passed": int(m_res.group(2)),
                    "failed": int(m_res.group(3)),
                    "ignored": int(m_res.group(4)),
                }
            )

    return {
        "sections": sections,
        "passed": sum(s["passed"] for s in sections),
        "failed": sum(s["failed"] for s in sections),
        "ignored": sum(s["ignored"] for s in sections),
    }


def collect_cargo_results(
    arm7_text: str | None,
    arm7_rc: int | None,
    core_text: str | None,
    core_rc: int | None,
    arm7_doc_text: str | None,
    arm7_doc_rc: int | None,
) -> dict[str, Any] | None:
    if arm7_text is None and core_text is None and arm7_doc_text is None:
        return None

    out: dict[str, Any] = {}
    if arm7_text is not None:
        parsed = parse_cargo_test_output(arm7_text)
        ok = (arm7_rc == 0) if arm7_rc is not None else (parsed["failed"] == 0)
        out["arm7tdmi_tests"] = {
            "status": "ok" if ok else "fail",
            "passed": parsed["passed"],
            "failed": parsed["failed"],
            "ignored": parsed["ignored"],
        }

    if core_text is not None:
        parsed = parse_cargo_test_output(core_text)
        unit_secs = [s for s in parsed["sections"] if s["kind"] == "unit"]
        integ_secs = [s for s in parsed["sections"] if s["kind"] == "integration"]
        doc_secs = [s for s in parsed["sections"] if s["kind"] == "doctest"]

        ok = (core_rc == 0) if core_rc is not None else (parsed["failed"] == 0)
        out["core_unit_tests"] = {
            "status": "ok" if (ok and sum(s["failed"] for s in unit_secs) == 0) else "fail",
            "passed": sum(s["passed"] for s in unit_secs),
            "failed": sum(s["failed"] for s in unit_secs),
            "ignored": sum(s["ignored"] for s in unit_secs),
        }
        out["regression_roms"] = {
            "status": "ok" if (ok and sum(s["failed"] for s in integ_secs) == 0) else "fail",
            "passed": sum(s["passed"] for s in integ_secs),
            "failed": sum(s["failed"] for s in integ_secs),
            "ignored": sum(s["ignored"] for s in integ_secs),
            "targets": [s["target"] for s in integ_secs],
        }
        out["core_doctests"] = {
            "status": "ok" if (ok and sum(s["failed"] for s in doc_secs) == 0) else "fail",
            "passed": sum(s["passed"] for s in doc_secs),
            "failed": sum(s["failed"] for s in doc_secs),
            "ignored": sum(s["ignored"] for s in doc_secs),
        }

    if arm7_doc_text is not None:
        parsed = parse_cargo_test_output(arm7_doc_text)
        ok = (arm7_doc_rc == 0) if arm7_doc_rc is not None else (parsed["failed"] == 0)
        out["arm7tdmi_doctests"] = {
            "status": "ok" if ok else "fail",
            "passed": parsed["passed"],
            "failed": parsed["failed"],
            "ignored": parsed["ignored"],
            "informational": True,
        }

    return out


def run_cargo_in_dir(repo_dir: Path, target_dir: Path | None = None) -> dict[str, Any]:
    env = os.environ.copy()
    if target_dir is not None:
        env["CARGO_TARGET_DIR"] = str(target_dir)

    def _exec(args: list[str]) -> tuple[str, int]:
        res = subprocess.run(
            args,
            cwd=str(repo_dir),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        return res.stdout, res.returncode

    arm7_out, arm7_rc = _exec(["cargo", "test", "-p", "arm7tdmi", "--lib", "--tests"])
    core_out, core_rc = _exec(["cargo", "test", "-p", "rustboyadvance-core"])
    arm7_doc_out, arm7_doc_rc = _exec(["cargo", "test", "-p", "arm7tdmi", "--doc"])
    result = collect_cargo_results(
        arm7_out, arm7_rc, core_out, core_rc, arm7_doc_out, arm7_doc_rc
    )
    assert result is not None
    return result


def parse_only_suites(only_arg: str | None) -> set[str] | None:
    if not only_arg:
        return None
    picked = {tok.strip().lower() for tok in only_arg.split(",") if tok.strip()}
    unknown = sorted(picked - VALID_ONLY_SUITES)
    if unknown:
        raise ValueError(
            f"unknown suite(s) in --only: {', '.join(unknown)} "
            f"(valid: {', '.join(sorted(VALID_ONLY_SUITES))})"
        )
    return picked


def run_suite_command(args: argparse.Namespace) -> int:
    try:
        only = parse_only_suites(args.only)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    def want(name: str) -> bool:
        return only is None or name in only

    assets_dir = Path(args.assets_dir) if args.assets_dir else None
    inspect_bin = Path(args.inspect_bin)
    bios_path = Path(args.bios) if args.bios else (assets_dir / "bios.bin" if assets_dir else None)
    suite_path = (
        Path(args.suite)
        if args.suite
        else (assets_dir / "suite.gba" if assets_dir and (want("mgba") or want("video")) else None)
    )
    fuzzarm_dir = Path(args.fuzzarm_dir) if args.fuzzarm_dir else None
    if fuzzarm_dir is None and assets_dir is not None and want("fuzzarm"):
        candidate = assets_dir / "fuzzarm"
        if candidate.is_dir() or (only is not None and "fuzzarm" in only):
            fuzzarm_dir = candidate

    gba_tests_dir = Path(args.gba_tests_dir) if args.gba_tests_dir and want("gba-tests") else None
    nes_rom = Path(args.nes_rom) if args.nes_rom and want("nes") else None
    armwrestler_rom = Path(args.armwrestler) if args.armwrestler and want("local") else None
    out_path = Path(args.out)

    run_mgba = want("mgba") and suite_path is not None
    run_video = want("video") and suite_path is not None
    run_fuzzarm = want("fuzzarm") and fuzzarm_dir is not None

    if not inspect_bin.is_file():
        print(f"error: --inspect-bin not found: {inspect_bin}", file=sys.stderr)
        return 2
    if bios_path is None or not bios_path.is_file():
        print(f"error: --bios not found: {bios_path}", file=sys.stderr)
        return 2
    if (run_mgba or run_video) and (suite_path is None or not suite_path.is_file()):
        print(f"error: --suite not found: {suite_path}", file=sys.stderr)
        return 2
    if gba_tests_dir is not None and not gba_tests_dir.is_dir():
        print(f"error: --gba-tests-dir not found: {gba_tests_dir}", file=sys.stderr)
        return 2
    if run_fuzzarm and (fuzzarm_dir is None or not fuzzarm_dir.is_dir()):
        print(f"error: --fuzzarm-dir not found: {fuzzarm_dir}", file=sys.stderr)
        return 2
    if nes_rom is not None and not nes_rom.is_file():
        print(f"error: --nes-rom not found: {nes_rom}", file=sys.stderr)
        return 2
    if armwrestler_rom is not None and not armwrestler_rom.is_file():
        print(f"error: --armwrestler not found: {armwrestler_rom}", file=sys.stderr)
        return 2

    t_start = time.perf_counter()
    jobs = max(1, args.jobs)

    # 1. Run mGBA suites, Video subtests, jsmolka/gba-tests, FuzzARM, and optional local ROMs in parallel
    mgba_results: dict[str, dict[str, Any]] = {}
    video_results: dict[str, dict[str, Any]] = {}
    gba_tests_results: dict[str, dict[str, Any]] = {}
    fuzzarm_results: dict[str, dict[str, Any]] = {}
    local_results: dict[str, dict[str, Any]] = {}

    local_rom_specs: list[tuple[str, Path]] = []
    if armwrestler_rom is not None:
        local_rom_specs.append(("armwrestler", armwrestler_rom))

    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
        suite_futs = (
            [
                pool.submit(run_mgba_suite, inspect_bin, bios_path, suite_path, idx, name, extra)
                for idx, name, extra in MGBA_SUITES
            ]
            if run_mgba and suite_path is not None
            else []
        )
        video_futs = (
            [
                pool.submit(run_mgba_video_subtest, inspect_bin, bios_path, suite_path, vidx, vname)
                for vidx, vname in MGBA_VIDEO_SUBTESTS
            ]
            if run_video and suite_path is not None
            else []
        )
        gba_test_futs = (
            [
                pool.submit(
                    run_gba_test_rom,
                    inspect_bin,
                    bios_path,
                    gba_tests_dir / rel_path,
                    gname,
                    reg,
                    dump_spec,
                )
                for gname, rel_path, reg, dump_spec in GBA_TESTS_ROMS
            ]
            if gba_tests_dir is not None
            else []
        )
        fuzzarm_futs = (
            [
                pool.submit(
                    run_fuzzarm_rom,
                    inspect_bin,
                    bios_path,
                    fuzzarm_dir / filename,
                    fname,
                )
                for fname, filename, _, _ in FUZZARM_ROMS
            ]
            if run_fuzzarm and fuzzarm_dir is not None
            else []
        )
        local_futs = [
            pool.submit(run_local_rom_check, inspect_bin, bios_path, lpath, lname)
            for lname, lpath in local_rom_specs
        ]

        for fut in suite_futs:
            name, res = fut.result()
            mgba_results[name] = res
        for fut in video_futs:
            name, res = fut.result()
            video_results[name] = res
        for fut in gba_test_futs:
            name, res = fut.result()
            gba_tests_results[name] = res
        for fut in fuzzarm_futs:
            name, res = fut.result()
            fuzzarm_results[name] = res
        for fut in local_futs:
            name, res = fut.result()
            local_results[name] = res

    # Preserve canonical ordering
    mgba_ordered = {name: mgba_results[name] for _, name, _ in MGBA_SUITES} if run_mgba else {}
    video_ordered = {name: video_results[name] for _, name in MGBA_VIDEO_SUBTESTS} if run_video else {}
    gba_tests_ordered = (
        {name: gba_tests_results[name] for name, _, _, _ in GBA_TESTS_ROMS}
        if gba_tests_dir is not None
        else None
    )
    fuzzarm_ordered = (
        {name: fuzzarm_results[name] for name, _, _, _ in FUZZARM_ROMS}
        if run_fuzzarm
        else None
    )
    local_ordered = (
        {lname: local_results[lname] for lname, _ in local_rom_specs}
        if local_rom_specs
        else None
    )

    # 2. Run nes.gba throughput benchmark serially to avoid CPU contention
    nes_bench = None
    if nes_rom is not None:
        nes_bench = run_nes_benchmark(inspect_bin, bios_path, nes_rom, args.nes_frames)

    # 3. Optional Cargo test summary
    cargo_results = None
    if args.run_cargo_in:
        cargo_results = run_cargo_in_dir(
            Path(args.run_cargo_in),
            Path(args.cargo_target_dir) if args.cargo_target_dir else None,
        )
    elif args.cargo_arm7_log or args.cargo_core_log or args.cargo_arm7_doc_log:
        arm7_txt = Path(args.cargo_arm7_log).read_text(encoding="utf-8", errors="replace") if args.cargo_arm7_log and Path(args.cargo_arm7_log).is_file() else None
        core_txt = Path(args.cargo_core_log).read_text(encoding="utf-8", errors="replace") if args.cargo_core_log and Path(args.cargo_core_log).is_file() else None
        doc_txt = Path(args.cargo_arm7_doc_log).read_text(encoding="utf-8", errors="replace") if args.cargo_arm7_doc_log and Path(args.cargo_arm7_doc_log).is_file() else None
        cargo_results = collect_cargo_results(
            arm7_txt,
            args.cargo_arm7_rc,
            core_txt,
            args.cargo_core_rc,
            doc_txt,
            args.cargo_arm7_doc_rc,
        )

    total_passed = sum(
        r["passed"] for r in mgba_ordered.values() if r.get("status") == "ok"
    )
    total_tests = sum(
        r["total"] for r in mgba_ordered.values() if r.get("status") == "ok"
    )
    total_video_diff = sum(
        r["diff_pixels"]
        for r in video_ordered.values()
        if r.get("status") == "ok" and r.get("diff_pixels") is not None
    )
    exact_video_count = sum(
        1 for r in video_ordered.values() if r.get("status") == "ok" and r.get("exact_match")
    )

    gba_tests_totals = None
    if gba_tests_ordered is not None:
        gba_tests_totals = {
            "passed": sum(
                1 for r in gba_tests_ordered.values() if r.get("status") == "ok" and r.get("passed")
            ),
            "total": len(gba_tests_ordered),
        }

    fuzzarm_totals = None
    if fuzzarm_ordered is not None:
        fuzzarm_totals = {
            "passed": sum(
                1 for r in fuzzarm_ordered.values() if r.get("status") == "ok" and r.get("passed")
            ),
            "failed": sum(
                1 for r in fuzzarm_ordered.values() if r.get("status") == "ok" and not r.get("passed")
            ),
            "errors": sum(
                1 for r in fuzzarm_ordered.values() if r.get("status") != "ok"
            ),
            "total": len(fuzzarm_ordered),
        }

    assets_meta: dict[str, Any] = {
        "bios": f"Cult-of-GBA/BIOS@{BIOS_COMMIT[:10]} (MIT)",
        "bios_sha256": sha256_file(bios_path),
    }
    if suite_path is not None and (run_mgba or run_video):
        assets_meta["suite"] = "mgba-emu/suite (MPL-2.0)"
        assets_meta["suite_sha256"] = sha256_file(suite_path)
    if gba_tests_ordered is not None:
        assets_meta["gba_tests"] = "jsmolka/gba-tests (MIT)"
    if fuzzarm_ordered is not None:
        assets_meta["fuzzarm"] = f"{FUZZARM_REPO}@{FUZZARM_COMMIT[:10]} ({FUZZARM_LICENSE})"

    payload: dict[str, Any] = {
        "schema_version": 2,
        "label": args.label or "run",
        "sha": args.sha or "",
        "elapsed_total_s": round(time.perf_counter() - t_start, 2),
        "assets": assets_meta,
        "gba_tests": gba_tests_ordered,
        "gba_tests_totals": gba_tests_totals,
        "fuzzarm": fuzzarm_ordered,
        "fuzzarm_totals": fuzzarm_totals,
        "mgba_suites": mgba_ordered,
        "mgba_totals": {
            "passed": total_passed,
            "total": total_tests,
            "suites_ok": sum(1 for r in mgba_ordered.values() if r.get("status") == "ok"),
            "suites_total": len(mgba_ordered),
        },
        "video_tests": video_ordered,
        "video_totals": {
            "exact_matches": exact_video_count,
            "tests_total": len(video_ordered),
            "total_diff_pixels": total_video_diff,
        },
        "nes_benchmark": nes_bench,
        "cargo_tests": cargo_results,
    }
    if local_ordered is not None:
        payload["local_suites"] = local_ordered

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")

    summary_parts: list[str] = []
    if gba_tests_totals is not None:
        summary_parts.append(
            f"gba-tests: {gba_tests_totals['passed']}/{gba_tests_totals['total']} passed"
        )
    if fuzzarm_totals is not None:
        summary_parts.append(
            f"FuzzARM: {fuzzarm_totals['passed']}/{fuzzarm_totals['total']} passed"
        )
    if mgba_ordered:
        summary_parts.append(
            f"mGBA: {total_passed}/{total_tests} "
            f"({payload['mgba_totals']['suites_ok']}/{payload['mgba_totals']['suites_total']} suites ok)"
        )
    if video_ordered:
        summary_parts.append(
            f"Video: {exact_video_count}/{len(video_ordered)} exact ({total_video_diff} px diff)"
        )
    if local_ordered:
        local_ok = sum(1 for r in local_ordered.values() if r.get("status") == "ok")
        summary_parts.append(f"Local: {local_ok}/{len(local_ordered)} ok")
    summary_parts.append(f"time={payload['elapsed_total_s']}s")
    print(f"[{payload['label']}] {', '.join(summary_parts)}", flush=True)
    if nes_bench and nes_bench.get("status") == "ok":
        print(
            f"[{payload['label']}] nes.gba: {nes_bench['fps']} FPS "
            f"({nes_bench['elapsed_ms']} ms / {nes_bench['frames']} frames, hash={nes_bench['hash']})",
            flush=True,
        )
    return 0


def fmt_suite_cell(entry: dict[str, Any] | None) -> str:
    if not entry:
        return "—"
    status = entry.get("status")
    if status == "ok":
        p, t = entry["passed"], entry["total"]
        mark = " ✅" if t > 0 and p == t else ""
        return f"{p}/{t}{mark}"
    if status == "panic":
        return "💥 PANIC"
    if status == "timeout":
        return "⏱️ TIMEOUT"
    return f"⚠️ {status}"


def fmt_video_cell(entry: dict[str, Any] | None) -> str:
    if not entry:
        return "—"
    status = entry.get("status")
    if status == "ok":
        diff = entry["diff_pixels"]
        if diff == 0:
            return "0 px diff ✅"
        return f"{diff:,} px diff"
    if status == "panic":
        return "💥 PANIC"
    if status == "timeout":
        return "⏱️ TIMEOUT"
    return f"⚠️ {status}"


def fmt_gba_test_cell(
    entry: dict[str, Any] | None,
    *,
    is_known_failure: bool = False,
    newly_fixed: bool = False,
) -> str:
    if not entry:
        return "—"
    status = entry.get("status")
    if status == "ok":
        if entry.get("passed"):
            return "PASS ✅ *(newly fixed)*" if newly_fixed else "PASS ✅"
        n = entry.get("failed_test")
        sec = entry.get("section")
        suffix = " *(known baseline)*" if is_known_failure else ""
        if sec:
            return f"Failed test {n} ({sec}) ❌{suffix}"
        return f"Failed test {n} ❌{suffix}"
    if status == "panic":
        return "💥 PANIC"
    if status == "timeout":
        return "⏱️ TIMEOUT"
    return f"⚠️ {status}"


def fmt_fuzzarm_cell(
    entry: dict[str, Any] | None,
    *,
    is_known_failure: bool = False,
    newly_fixed: bool = False,
) -> str:
    if not entry:
        return "—"
    status = entry.get("status")
    if status == "ok":
        if entry.get("passed"):
            return "PASS ✅ *(newly fixed)*" if newly_fixed else "PASS ✅"
        summary = entry.get("failure_summary") or "failed"
        suffix = " *(known baseline)*" if is_known_failure else ""
        return f"FAIL: `{summary}` ❌{suffix}"
    if status == "panic":
        return "💥 PANIC"
    if status == "timeout":
        return "⏱️ TIMEOUT"
    return f"⚠️ {status}"


def fmt_local_cell(entry: dict[str, Any] | None) -> str:
    if not entry:
        return "—"
    status = entry.get("status")
    if status == "ok":
        sha = (entry.get("framebuffer_sha256") or "")[:12]
        nb = entry.get("nonblack_pct")
        nb_s = f", {nb:.1f}% non-black" if nb is not None else ""
        return f"OK ({entry.get('frames', 0)}f, fb `{sha}`{nb_s})"
    if status == "panic":
        return "💥 PANIC"
    if status == "timeout":
        return "⏱️ TIMEOUT"
    return f"⚠️ {status}"


def load_baseline(path: Path | None) -> dict[str, Any] | None:
    if path is None:
        return None
    if not path.is_file():
        raise FileNotFoundError(f"baseline file not found: {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def fmt_cargo_cell(entry: dict[str, Any] | None) -> str:
    if not entry:
        return "—"
    p = entry.get("passed", 0)
    f = entry.get("failed", 0)
    ign = entry.get("ignored", 0)
    st = entry.get("status", "ok")
    ign_s = f", {ign} ignored" if ign else ""
    if st == "ok" and f == 0:
        return f"{p} passed{ign_s} ✅"
    return f"{p} passed, {f} failed ❌"


DEFAULT_CRITERION_NOISE_THRESHOLD = 0.03
CRITERION_BENCH_ORDER = ("run_60_frames", "nes_60_frames")


def _extract_frame_count(bench_name: str) -> int | None:
    m = re.search(r"(\d+)_frames\b", bench_name)
    return int(m.group(1)) if m else None


def load_criterion_benchmarks(
    criterion_dir: Path,
    noise_threshold: float = DEFAULT_CRITERION_NOISE_THRESHOLD,
) -> list[dict[str, Any]]:
    """Parse Criterion 0.7 JSON estimates from target/criterion into structured rows."""
    if not criterion_dir.is_dir():
        return []

    bench_dirs: set[Path] = set()
    for est_file in criterion_dir.rglob("estimates.json"):
        run_dir = est_file.parent
        if run_dir.name in ("new", "head"):
            bench_dirs.add(run_dir.parent)

    entries: list[dict[str, Any]] = []
    for bdir in bench_dirs:
        head_dir = bdir / "new"
        if not (head_dir / "estimates.json").is_file():
            head_dir = bdir / "head"
        if not (head_dir / "estimates.json").is_file():
            continue

        bench_id = bdir.relative_to(criterion_dir).as_posix()
        bench_meta_path = head_dir / "benchmark.json"
        if bench_meta_path.is_file():
            try:
                meta = json.loads(bench_meta_path.read_text(encoding="utf-8"))
                bench_id = meta.get("full_id") or meta.get("title") or bench_id
            except (OSError, ValueError):
                pass

        head_est = json.loads((head_dir / "estimates.json").read_text(encoding="utf-8"))
        head_med = head_est["median"]
        head_ms = head_med["point_estimate"] / 1e6
        head_lo_ms = head_med["confidence_interval"]["lower_bound"] / 1e6
        head_hi_ms = head_med["confidence_interval"]["upper_bound"] / 1e6

        frames = _extract_frame_count(bench_id)
        head_fps = (frames * 1000.0 / head_ms) if (frames and head_ms > 0) else None

        base_est_path = bdir / "base" / "estimates.json"
        change_est_path = bdir / "change" / "estimates.json"
        has_comparison = base_est_path.is_file() and change_est_path.is_file()

        entry: dict[str, Any] = {
            "name": bench_id,
            "frames": frames,
            "head_ms": head_ms,
            "head_lo_ms": head_lo_ms,
            "head_hi_ms": head_hi_ms,
            "head_fps": head_fps,
            "has_comparison": has_comparison,
            "base_ms": None,
            "base_fps": None,
            "change_point": None,
            "change_lo": None,
            "change_hi": None,
            "fps_change_pct": None,
            "verdict": "new",
        }

        if has_comparison:
            base_est = json.loads(base_est_path.read_text(encoding="utf-8"))
            change_est = json.loads(change_est_path.read_text(encoding="utf-8"))
            base_ms = base_est["median"]["point_estimate"] / 1e6
            base_fps = (frames * 1000.0 / base_ms) if (frames and base_ms > 0) else None

            chg_med = change_est["median"]
            pt = float(chg_med["point_estimate"])
            lo = float(chg_med["confidence_interval"]["lower_bound"])
            hi = float(chg_med["confidence_interval"]["upper_bound"])
            fps_chg = ((1.0 / (1.0 + pt)) - 1.0) * 100.0 if (1.0 + pt) > 1e-9 else None

            if hi < -noise_threshold:
                verdict = "improved"
            elif lo > noise_threshold:
                verdict = "regressed"
            else:
                verdict = "noise"

            entry.update(
                {
                    "base_ms": base_ms,
                    "base_fps": base_fps,
                    "change_point": pt,
                    "change_lo": lo,
                    "change_hi": hi,
                    "fps_change_pct": fps_chg,
                    "verdict": verdict,
                }
            )

        entries.append(entry)

    def _sort_key(item: dict[str, Any]) -> tuple[int, str]:
        name = item["name"]
        try:
            return (CRITERION_BENCH_ORDER.index(name), name)
        except ValueError:
            return (len(CRITERION_BENCH_ORDER), name)

    entries.sort(key=_sort_key)
    return entries


def _fmt_ms_fps(ms: float | None, fps: float | None) -> str:
    if ms is None:
        return "—"
    if fps is not None:
        return f"{ms:.2f} ms ({fps:.1f} FPS)"
    return f"{ms:.2f} ms"


def _fmt_signed_pct(val_pct: float) -> str:
    sign = "+" if val_pct >= 0 else ""
    return f"{sign}{val_pct:.1f}%"


def render_criterion_section(
    benchmarks: list[dict[str, Any]],
    has_base_context: bool,
    noise_threshold: float,
) -> list[str]:
    if not benchmarks:
        return []

    lines: list[str] = [
        f"#### Criterion Benchmarks *(informational only — ±{noise_threshold * 100:.0f}% noise threshold, does not fail CI)*"
    ]
    any_comparison = has_base_context or any(b["has_comparison"] for b in benchmarks)

    if any_comparison:
        lines.append("| Benchmark | Base | PR | Change (95% CI) | Verdict |")
        lines.append("| :--- | :---: | :---: | :---: | :---: |")
        for b in benchmarks:
            name_cell = f"`{b['name']}`"
            pr_cell = _fmt_ms_fps(b["head_ms"], b["head_fps"])
            if not b["has_comparison"]:
                lines.append(f"| {name_cell} | — | {pr_cell} | — | 🆕 New |")
                continue

            base_cell = _fmt_ms_fps(b["base_ms"], b["base_fps"])
            pt_pct = b["change_point"] * 100.0
            lo_pct = b["change_lo"] * 100.0
            hi_pct = b["change_hi"] * 100.0
            ci_str = f"[{_fmt_signed_pct(lo_pct)} .. {_fmt_signed_pct(hi_pct)}]"
            if b["fps_change_pct"] is not None:
                headline_chg = f"{_fmt_signed_pct(pt_pct)} time ({_fmt_signed_pct(b['fps_change_pct'])} FPS)"
            else:
                headline_chg = f"{_fmt_signed_pct(pt_pct)} time"

            verdict = b["verdict"]
            if verdict == "improved":
                chg_cell = f"**{headline_chg}** {ci_str}"
                verdict_cell = "🟢 Improved"
            elif verdict == "regressed":
                chg_cell = f"**{headline_chg}** {ci_str}"
                verdict_cell = "🟡 Regressed"
            else:
                chg_cell = f"{headline_chg} {ci_str}"
                verdict_cell = "⚪ Within noise"

            lines.append(
                f"| {name_cell} | {base_cell} | {pr_cell} | {chg_cell} | {verdict_cell} |"
            )
    else:
        lines.append("| Benchmark | Median (95% CI) | Throughput |")
        lines.append("| :--- | :---: | :---: |")
        for b in benchmarks:
            name_cell = f"`{b['name']}`"
            med_cell = f"{b['head_ms']:.2f} ms [{b['head_lo_ms']:.2f} .. {b['head_hi_ms']:.2f} ms]"
            fps_cell = f"{b['head_fps']:.1f} FPS" if b["head_fps"] is not None else "—"
            lines.append(f"| {name_cell} | {med_cell} | {fps_cell} |")

    lines.append("")
    return lines


def render_comparison(
    base: dict[str, Any] | None,
    head: dict[str, Any],
    criterion_benchmarks: list[dict[str, Any]] | None = None,
    criterion_noise_threshold: float = DEFAULT_CRITERION_NOISE_THRESHOLD,
    baseline: dict[str, Any] | None = None,
) -> tuple[str, list[str]]:
    regressions: list[str] = []
    lines: list[str] = [REPORT_MARKER]

    head_sha = (head.get("sha") or "")[:7]
    base_sha = (base.get("sha") or "")[:7] if base else ""

    # --- Evaluate mGBA suites ---
    h_mgba = head.get("mgba_suites") or {}
    b_mgba = (base.get("mgba_suites") or {}) if base else {}
    suite_names = list(h_mgba.keys())
    if b_mgba:
        for k in b_mgba.keys():
            if k not in suite_names:
                suite_names.append(k)

    suite_rows: list[str] = []
    net_suite_delta = 0
    if suite_names:
        for name in suite_names:
            b = b_mgba.get(name) if b_mgba else None
            h = h_mgba.get(name)
            if base is None or not b_mgba:
                suite_rows.append(f"| {name} | {fmt_suite_cell(h)} |")
                continue

            b_ok = b is not None and b.get("status") == "ok"
            h_ok = h is not None and h.get("status") == "ok"
            if b_ok and h_ok:
                delta = h["passed"] - b["passed"]
                net_suite_delta += delta
                if delta > 0:
                    delta_s = f"**+{delta}** 🟢"
                elif delta < 0:
                    delta_s = f"**{delta}** 🔴"
                    regressions.append(
                        f"mGBA `{name}`: {b['passed']}/{b['total']} → {h['passed']}/{h['total']} ({delta})"
                    )
                else:
                    delta_s = "0"
            elif b_ok and not h_ok:
                st = (h or {}).get("status", "missing").upper()
                delta_s = f"**{st}** 🔴"
                regressions.append(f"mGBA `{name}`: {b['passed']}/{b['total']} → {st}")
            elif not b_ok and h_ok:
                net_suite_delta += h["passed"]
                delta_s = f"**+{h['passed']} (PASS)** 🟢"
            else:
                delta_s = "—"

            suite_rows.append(f"| {name} | {fmt_suite_cell(b)} | {fmt_suite_cell(h)} | {delta_s} |")

    # Total mGBA row
    h_mgba_tot = head.get("mgba_totals") or {"passed": 0, "total": 0}
    h_tot_p = h_mgba_tot.get("passed", 0)
    h_tot_t = h_mgba_tot.get("total", 0)
    if suite_names:
        if base is not None and b_mgba:
            b_mgba_tot = base.get("mgba_totals") or {"passed": 0, "total": 0}
            b_tot_p = b_mgba_tot.get("passed", 0)
            b_tot_t = b_mgba_tot.get("total", 0)
            tot_delta = h_tot_p - b_tot_p
            if tot_delta > 0:
                tot_delta_s = f"**+{tot_delta}** 🟢"
            elif tot_delta < 0:
                tot_delta_s = f"**{tot_delta}** 🔴"
            else:
                tot_delta_s = "**0**"
            suite_rows.append(
                f"| **Total** | **{b_tot_p}/{b_tot_t}** | **{h_tot_p}/{h_tot_t}** | {tot_delta_s} |"
            )
        else:
            suite_rows.append(f"| **Total** | **{h_tot_p}/{h_tot_t}** |")

    # --- Evaluate Video subtests ---
    h_video = head.get("video_tests") or {}
    b_video = (base.get("video_tests") or {}) if base else {}
    video_names = list(h_video.keys())
    if b_video:
        for k in b_video.keys():
            if k not in video_names:
                video_names.append(k)

    video_rows: list[str] = []
    video_improved = 0
    if video_names:
        for name in video_names:
            b = b_video.get(name) if b_video else None
            h = h_video.get(name)
            if base is None or not b_video:
                video_rows.append(f"| {name} | {fmt_video_cell(h)} |")
                continue

            b_ok = b is not None and b.get("status") == "ok" and b.get("diff_pixels") is not None
            h_ok = h is not None and h.get("status") == "ok" and h.get("diff_pixels") is not None
            if b_ok and h_ok:
                diff_delta = h["diff_pixels"] - b["diff_pixels"]
                if diff_delta < 0:
                    video_improved += 1
                    suffix = " (PASS)" if h["diff_pixels"] == 0 else ""
                    delta_s = f"**{diff_delta:,} px{suffix}** 🟢"
                elif diff_delta > 0:
                    delta_s = f"**+{diff_delta:,} px** 🔴"
                    regressions.append(
                        f"Video `{name}`: {b['diff_pixels']:,} px diff → {h['diff_pixels']:,} px diff (+{diff_delta:,} px)"
                    )
                else:
                    delta_s = "0 px"
            elif b_ok and not h_ok:
                st = (h or {}).get("status", "missing").upper()
                delta_s = f"**{st}** 🔴"
                regressions.append(f"Video `{name}`: {b['diff_pixels']:,} px diff → {st}")
            elif not b_ok and h_ok:
                video_improved += 1
                delta_s = "**RECOVERED** 🟢"
            else:
                delta_s = "—"

            video_rows.append(f"| {name} | {fmt_video_cell(b)} | {fmt_video_cell(h)} | {delta_s} |")

    h_vid_tot = head.get("video_totals") or {
        "exact_matches": 0,
        "tests_total": 0,
        "total_diff_pixels": 0,
    }
    h_v_exact = h_vid_tot.get("exact_matches", 0)
    h_v_total = h_vid_tot.get("tests_total", 0)
    h_v_px = h_vid_tot.get("total_diff_pixels", 0)
    if video_names:
        if base is not None and b_video:
            b_vid_tot = base.get("video_totals") or {
                "exact_matches": 0,
                "tests_total": 0,
                "total_diff_pixels": 0,
            }
            b_v_exact = b_vid_tot.get("exact_matches", 0)
            b_v_total = b_vid_tot.get("tests_total", 0)
            b_v_px = b_vid_tot.get("total_diff_pixels", 0)
            v_px_delta = h_v_px - b_v_px
            if v_px_delta < 0:
                v_delta_s = f"**{v_px_delta:,} px** 🟢"
            elif v_px_delta > 0:
                v_delta_s = f"**+{v_px_delta:,} px** 🔴"
            else:
                v_delta_s = "**0 px**"
            video_rows.append(
                f"| **Total** | **{b_v_exact}/{b_v_total} exact ({b_v_px:,} px)** | "
                f"**{h_v_exact}/{h_v_total} exact ({h_v_px:,} px)** | {v_delta_s} |"
            )
        else:
            video_rows.append(f"| **Total** | **{h_v_exact}/{h_v_total} exact ({h_v_px:,} px)** |")

    # --- Evaluate jsmolka/gba-tests ---
    h_gba_tests = head.get("gba_tests") or {}
    b_gba_tests = (base.get("gba_tests") or {}) if base else {}
    gt_baseline = (baseline.get("gba_tests") or {}) if baseline else {}
    gt_expected_pass = set(gt_baseline.get("expected_pass") or [])
    gt_known_failures: dict[str, Any] = gt_baseline.get("known_failures") or {}

    gba_test_names = list(h_gba_tests.keys())
    if b_gba_tests:
        for k in b_gba_tests.keys():
            if k not in gba_test_names:
                gba_test_names.append(k)

    gba_test_rows: list[str] = []
    gba_tests_net_delta = 0
    if gba_test_names:
        for name in gba_test_names:
            b = b_gba_tests.get(name) if b_gba_tests else None
            h = h_gba_tests.get(name)
            in_known = name in gt_known_failures
            if base is None or not b_gba_tests:
                h_ok = h is not None and h.get("status") == "ok"
                h_pass = h_ok and bool(h.get("passed"))
                newly_fixed = in_known and h_pass
                if gt_baseline:
                    if name in gt_expected_pass and not h_pass:
                        regressions.append(
                            f"gba-tests `{name}`: expected PASS per baseline → {fmt_gba_test_cell(h)}"
                        )
                    elif in_known:
                        if not h_ok:
                            st = (h or {}).get("status", "missing").upper()
                            regressions.append(
                                f"gba-tests `{name}`: regressed from known failure to {st}"
                            )
                        elif not h_pass:
                            base_ft = gt_known_failures[name].get("failed_test")
                            head_ft = h.get("failed_test")
                            if (
                                isinstance(base_ft, int)
                                and isinstance(head_ft, int)
                                and head_ft < base_ft
                            ):
                                regressions.append(
                                    f"gba-tests `{name}`: Failed test {base_ft} (baseline) → Failed test {head_ft}"
                                )
                    elif not h_pass:
                        regressions.append(
                            f"gba-tests `{name}`: unexpected failure ({fmt_gba_test_cell(h)})"
                        )
                gba_test_rows.append(
                    f"| `{name}` | {fmt_gba_test_cell(h, is_known_failure=(in_known and not h_pass), newly_fixed=newly_fixed)} |"
                )
                continue

            b_ok = b is not None and b.get("status") == "ok"
            h_ok = h is not None and h.get("status") == "ok"
            if b_ok and h_ok:
                b_pass = bool(b.get("passed"))
                h_pass = bool(h.get("passed"))
                if b_pass and h_pass:
                    delta_s = "—"
                elif not b_pass and h_pass:
                    delta_s = "**FIXED** 🟢"
                elif b_pass and not h_pass:
                    delta_s = "**REGRESSED** 🔴"
                    sec = f" ({h['section']})" if h.get("section") else ""
                    regressions.append(
                        f"gba-tests `{name}`: PASS → Failed test {h.get('failed_test')}{sec}"
                    )
                else:
                    b_n = b.get("failed_test") or 0
                    h_n = h.get("failed_test") or 0
                    if h_n > b_n:
                        delta_s = f"**test {b_n} → {h_n}** 🟢"
                    elif h_n < b_n:
                        delta_s = f"**test {b_n} → {h_n}** 🔴"
                        regressions.append(
                            f"gba-tests `{name}`: Failed test {b_n} → Failed test {h_n}"
                        )
                    else:
                        delta_s = "—"
            elif b_ok and not h_ok:
                st = (h or {}).get("status", "missing").upper()
                delta_s = f"**{st}** 🔴"
                regressions.append(f"gba-tests `{name}`: {fmt_gba_test_cell(b)} → {st}")
            elif not b_ok and h_ok:
                delta_s = "**FIXED** 🟢" if h.get("passed") else "**RECOVERED** 🟢"
            else:
                delta_s = "—"

            gba_test_rows.append(
                f"| `{name}` | {fmt_gba_test_cell(b)} | {fmt_gba_test_cell(h)} | {delta_s} |"
            )

        h_gt_tot = head.get("gba_tests_totals") or {
            "passed": sum(
                1 for r in h_gba_tests.values() if r.get("status") == "ok" and r.get("passed")
            ),
            "total": len(h_gba_tests),
        }
        h_gt_p, h_gt_t = h_gt_tot["passed"], h_gt_tot["total"]
        if base is not None and b_gba_tests:
            b_gt_tot = base.get("gba_tests_totals") or {
                "passed": sum(
                    1 for r in b_gba_tests.values() if r.get("status") == "ok" and r.get("passed")
                ),
                "total": len(b_gba_tests),
            }
            b_gt_p, b_gt_t = b_gt_tot["passed"], b_gt_tot["total"]
            gba_tests_net_delta = h_gt_p - b_gt_p
            if gba_tests_net_delta > 0:
                gt_delta_s = f"**+{gba_tests_net_delta}** 🟢"
            elif gba_tests_net_delta < 0:
                gt_delta_s = f"**{gba_tests_net_delta}** 🔴"
            else:
                gt_delta_s = "**0**"
            gba_test_rows.append(
                f"| **Total** | **{b_gt_p}/{b_gt_t} passed** | **{h_gt_p}/{h_gt_t} passed** | {gt_delta_s} |"
            )
        else:
            gba_test_rows.append(f"| **Total** | **{h_gt_p}/{h_gt_t} passed** |")

    # --- Evaluate DenSinH/FuzzARM ---
    h_fuzzarm = head.get("fuzzarm") or {}
    b_fuzzarm = (base.get("fuzzarm") or {}) if base else {}
    fa_baseline = (baseline.get("fuzzarm") or {}) if baseline else {}
    fa_expected_pass = set(fa_baseline.get("expected_pass") or [])
    fa_known_failures: dict[str, Any] = fa_baseline.get("known_failures") or {}

    fuzzarm_names = list(h_fuzzarm.keys())
    if b_fuzzarm:
        for k in b_fuzzarm.keys():
            if k not in fuzzarm_names:
                fuzzarm_names.append(k)

    fuzzarm_rows: list[str] = []
    fuzzarm_net_delta = 0
    if fuzzarm_names:
        for name in fuzzarm_names:
            b = b_fuzzarm.get(name) if b_fuzzarm else None
            h = h_fuzzarm.get(name)
            in_known = name in fa_known_failures
            if base is None or not b_fuzzarm:
                h_ok = h is not None and h.get("status") == "ok"
                h_pass = h_ok and bool(h.get("passed"))
                newly_fixed = in_known and h_pass
                if fa_baseline:
                    if name in fa_expected_pass and not h_pass:
                        regressions.append(
                            f"FuzzARM `{name}`: expected PASS per baseline → {fmt_fuzzarm_cell(h)}"
                        )
                    elif in_known:
                        if not h_ok:
                            st = (h or {}).get("status", "missing").upper()
                            regressions.append(
                                f"FuzzARM `{name}`: regressed from known failure to {st}"
                            )
                    elif not h_pass:
                        regressions.append(
                            f"FuzzARM `{name}`: unexpected failure ({fmt_fuzzarm_cell(h)})"
                        )
                fuzzarm_rows.append(
                    f"| `{name}` | {fmt_fuzzarm_cell(h, is_known_failure=(in_known and not h_pass), newly_fixed=newly_fixed)} |"
                )
                continue

            b_ok = b is not None and b.get("status") == "ok"
            h_ok = h is not None and h.get("status") == "ok"
            h_pass = h_ok and bool(h.get("passed"))
            if b_ok and h_ok:
                b_pass = bool(b.get("passed"))
                if b_pass and h_pass:
                    delta_s = "—"
                elif not b_pass and h_pass:
                    delta_s = "**FIXED** 🟢"
                elif b_pass and not h_pass:
                    delta_s = "**REGRESSED** 🔴"
                    regressions.append(
                        f"FuzzARM `{name}`: PASS → {h.get('failure_summary') or 'FAIL'}"
                    )
                else:
                    b_op = f"{b.get('failed_mode') or ''} {b.get('failed_opcode') or ''}".strip()
                    h_op = f"{h.get('failed_mode') or ''} {h.get('failed_opcode') or ''}".strip()
                    if b_op and h_op and b_op != h_op:
                        delta_s = f"`{b_op}` → `{h_op}`"
                    else:
                        delta_s = "—"
            elif b_ok and not h_ok:
                st = (h or {}).get("status", "missing").upper()
                delta_s = f"**{st}** 🔴"
                regressions.append(f"FuzzARM `{name}`: {fmt_fuzzarm_cell(b)} → {st}")
            elif not b_ok and h_ok:
                delta_s = "**FIXED** 🟢" if h_pass else "**RECOVERED** 🟢"
            else:
                delta_s = "—"

            fuzzarm_rows.append(
                f"| `{name}` | {fmt_fuzzarm_cell(b, is_known_failure=(in_known and b_ok and not b.get('passed')))} | "
                f"{fmt_fuzzarm_cell(h, is_known_failure=(in_known and h_ok and not h_pass), newly_fixed=(in_known and h_pass))} | {delta_s} |"
            )

        h_fa_tot = head.get("fuzzarm_totals") or {
            "passed": sum(
                1 for r in h_fuzzarm.values() if r.get("status") == "ok" and r.get("passed")
            ),
            "total": len(h_fuzzarm),
        }
        h_fa_p, h_fa_t = h_fa_tot["passed"], h_fa_tot["total"]
        if base is not None and b_fuzzarm:
            b_fa_tot = base.get("fuzzarm_totals") or {
                "passed": sum(
                    1 for r in b_fuzzarm.values() if r.get("status") == "ok" and r.get("passed")
                ),
                "total": len(b_fuzzarm),
            }
            b_fa_p, b_fa_t = b_fa_tot["passed"], b_fa_tot["total"]
            fuzzarm_net_delta = h_fa_p - b_fa_p
            if fuzzarm_net_delta > 0:
                fa_delta_s = f"**+{fuzzarm_net_delta}** 🟢"
            elif fuzzarm_net_delta < 0:
                fa_delta_s = f"**{fuzzarm_net_delta}** 🔴"
            else:
                fa_delta_s = "**0**"
            fuzzarm_rows.append(
                f"| **Total** | **{b_fa_p}/{b_fa_t} passed** | **{h_fa_p}/{h_fa_t} passed** | {fa_delta_s} |"
            )
        else:
            fuzzarm_rows.append(f"| **Total** | **{h_fa_p}/{h_fa_t} passed** |")

    # --- Evaluate optional local user-supplied suites ---
    h_local = head.get("local_suites") or {}
    local_rows: list[str] = []
    for lname, lentry in h_local.items():
        if lentry.get("status") == "panic":
            regressions.append(f"Local `{lname}`: PANIC ({lentry.get('error', '')})")
        local_rows.append(f"| `{lname}` | {fmt_local_cell(lentry)} |")

    # --- Evaluate Cargo tests ---
    cargo_rows: list[str] = []
    h_cargo = head.get("cargo_tests") or {}
    b_cargo = (base.get("cargo_tests") or {}) if base else {}
    cargo_labels = [
        ("arm7tdmi_tests", "`arm7tdmi` (`--lib --tests`)", False, ()),
        (
            "core_unit_tests",
            "`rustboyadvance-core` unit tests",
            False,
            ("core_unit_and_gba_tests",),
        ),
        ("regression_roms", "`rustboyadvance-core` C regression ROMs", False, ()),
        ("core_doctests", "`rustboyadvance-core` doctests", False, ()),
        ("arm7tdmi_doctests", "`arm7tdmi` doctests *(informational)*", True, ()),
    ]
    if h_cargo:
        for key, label, is_info, aliases in cargo_labels:
            he = h_cargo.get(key)
            if he is None:
                for alias in aliases:
                    if alias in h_cargo:
                        he = h_cargo[alias]
                        break
            be = b_cargo.get(key) if b_cargo else None
            if be is None and b_cargo:
                for alias in aliases:
                    if alias in b_cargo:
                        be = b_cargo[alias]
                        break
            if he is None and be is None:
                continue
            if not is_info and he and (he.get("status") != "ok" or he.get("failed", 0) > 0):
                regressions.append(f"Cargo {label}: failed ({he.get('failed', 0)} failing)")
            if base is not None and b_cargo:
                if be and he:
                    d = he.get("passed", 0) - be.get("passed", 0)
                    if is_info and be.get("status") != "ok" and he.get("status") == "ok":
                        ds = "**FIXED** 🟢"
                    elif is_info and be.get("status") == "ok" and he.get("status") != "ok":
                        ds = "**FAIL** 🔴"
                        regressions.append(f"Cargo {label}: regressed from ok to fail")
                    elif d > 0:
                        ds = f"**+{d}** 🟢"
                    elif d < 0:
                        ds = f"{d}"
                    else:
                        ds = "0"
                else:
                    ds = "—"
                cargo_rows.append(f"| {label} | {fmt_cargo_cell(be)} | {fmt_cargo_cell(he)} | {ds} |")
            else:
                cargo_rows.append(f"| {label} | {fmt_cargo_cell(he)} |")

    # --- Evaluate nes.gba benchmark (informational for speed; panic is a regression) ---
    h_nes = head.get("nes_benchmark")
    b_nes = base.get("nes_benchmark") if base else None
    if h_nes and h_nes.get("status") != "ok":
        regressions.append(f"`external/gba-tests/nes/nes.gba`: {h_nes.get('status', 'error').upper()}")

    # --- Build headline ---
    if regressions:
        headline = f"### ❌ Automated Test Suite — Regression detected ({len(regressions)} issue{'s' if len(regressions) != 1 else ''})"
    elif base is not None:
        parts: list[str] = []
        tot_delta = h_tot_p - (base.get("mgba_totals") or {}).get("passed", 0) if (suite_names and b_mgba) else 0
        v_px_delta = h_v_px - (base.get("video_totals") or {}).get("total_diff_pixels", 0) if (video_names and b_video) else 0
        if gba_tests_net_delta > 0:
            parts.append(f"+{gba_tests_net_delta} gba-tests")
        if fuzzarm_net_delta > 0:
            parts.append(f"+{fuzzarm_net_delta} FuzzARM")
        if tot_delta > 0:
            parts.append(f"+{tot_delta} mGBA tests")
        if v_px_delta < 0:
            parts.append(f"{v_px_delta:,} video diff px")
        if parts:
            headline = f"### ✅ Automated Test Suite — {', '.join(parts)} (no regressions)"
        else:
            summary_bits: list[str] = []
            if h_fuzzarm:
                h_fa_tot = head.get("fuzzarm_totals") or {}
                summary_bits.append(
                    f"{h_fa_tot.get('passed', 0)}/{h_fa_tot.get('total', len(h_fuzzarm))} FuzzARM"
                )
            if suite_names:
                summary_bits.append(f"{h_tot_p}/{h_tot_t} mGBA tests")
            detail = f" ({', '.join(summary_bits)})" if summary_bits else ""
            headline = f"### ✅ Automated Test Suite — No regressions{detail}"
    else:
        summary_bits = []
        if h_gba_tests:
            h_gt_tot = head.get("gba_tests_totals") or {}
            summary_bits.append(
                f"{h_gt_tot.get('passed', 0)}/{h_gt_tot.get('total', len(h_gba_tests))} gba-tests"
            )
        if h_fuzzarm:
            h_fa_tot = head.get("fuzzarm_totals") or {}
            summary_bits.append(
                f"{h_fa_tot.get('passed', 0)}/{h_fa_tot.get('total', len(h_fuzzarm))} FuzzARM"
            )
        if suite_names:
            summary_bits.append(f"{h_tot_p}/{h_tot_t} mGBA tests")
        if video_names:
            summary_bits.append(f"{h_v_exact}/{h_v_total} video exact")
        headline = f"### ✅ Automated Test Suite — {', '.join(summary_bits) if summary_bits else 'OK'}"

    lines.append(headline)
    lines.append("")

    meta_parts: list[str] = []
    if base is not None:
        b_ref = f"`{base_sha}`" if base_sha else f"`{base.get('label', 'base')}`"
        h_ref = f"`{head_sha}`" if head_sha else f"`{head.get('label', 'head')}`"
        meta_parts.append(f"**Comparing:** {b_ref} → {h_ref}")
    elif head_sha:
        meta_parts.append(f"**Commit:** `{head_sha}` *(base comparison unavailable)*")
    assets_obj = head.get("assets") or {}
    if assets_obj.get("bios"):
        meta_parts.append(f"**BIOS:** `{assets_obj['bios']}`")
    suite_labels = [
        f"`{assets_obj[k]}`"
        for k in ("gba_tests", "fuzzarm", "suite")
        if assets_obj.get(k)
    ]
    if suite_labels:
        meta_parts.append(f"**Suites:** {', '.join(suite_labels)}")
    lines.append(" · ".join(meta_parts))
    lines.append("")

    if regressions:
        lines.append("> [!CAUTION]")
        lines.append("> **Correctness regressions detected:**")
        for reg in regressions:
            lines.append(f"> - {reg}")
        lines.append("")

    # Cargo table
    if cargo_rows:
        lines.append("#### Cargo Tests")
        if base is not None and b_cargo:
            lines.append("| Suite | Base | PR | Delta |")
            lines.append("| :--- | :---: | :---: | :---: |")
        else:
            lines.append("| Suite | Result |")
            lines.append("| :--- | :---: |")
        lines.extend(cargo_rows)
        lines.append("")

    # jsmolka/gba-tests table
    if gba_test_rows:
        lines.append("#### jsmolka/gba-tests")
        if base is not None and b_gba_tests:
            lines.append("| ROM | Base | PR | Delta |")
            lines.append("| :--- | :---: | :---: | :---: |")
        else:
            lines.append("| ROM | Result |")
            lines.append("| :--- | :---: |")
        lines.extend(gba_test_rows)
        lines.append("")

    # DenSinH/FuzzARM table
    if fuzzarm_rows:
        lines.append(f"#### FuzzARM (`{FUZZARM_REPO}@{FUZZARM_COMMIT[:10]}`, {FUZZARM_LICENSE})")
        if base is not None and b_fuzzarm:
            lines.append("| ROM | Base | PR | Delta |")
            lines.append("| :--- | :---: | :---: | :---: |")
        else:
            lines.append("| ROM | Result |")
            lines.append("| :--- | :---: |")
        lines.extend(fuzzarm_rows)
        lines.append("")

    # mGBA Test Suite table
    if suite_rows:
        lines.append("#### mGBA Test Suite")
        if base is not None and b_mgba:
            lines.append("| Suite | Base | PR | Delta |")
            lines.append("| :--- | :---: | :---: | :---: |")
        else:
            lines.append("| Suite | Result |")
            lines.append("| :--- | :---: |")
        lines.extend(suite_rows)
        lines.append("")

    # Video table
    if video_rows:
        lines.append("#### mGBA Video Tests (Actual vs Expected Framebuffer Diff)")
        if base is not None and b_video:
            lines.append("| Video Test | Base | PR | Delta |")
            lines.append("| :--- | :---: | :---: | :---: |")
        else:
            lines.append("| Video Test | Result |")
            lines.append("| :--- | :---: |")
        lines.extend(video_rows)
        lines.append("")

    # Local user-supplied suites table (optional)
    if local_rows:
        lines.append("#### Local User-Supplied Suites *(informational — excluded from public CI)*")
        lines.append("| Suite | Result |")
        lines.append("| :--- | :---: |")
        lines.extend(local_rows)
        lines.append("")

    # Criterion statistical benchmarks (preferred) or legacy single-run nes.gba fallback
    if criterion_benchmarks:
        lines.extend(
            render_criterion_section(
                criterion_benchmarks,
                has_base_context=(base is not None),
                noise_threshold=criterion_noise_threshold,
            )
        )
    elif h_nes is not None:
        lines.append("#### Throughput Benchmark *(informational only — runner jitter does not fail CI)*")
        if base is not None and b_nes is not None:
            lines.append("| Benchmark | Base | PR | Delta |")
            lines.append("| :--- | :---: | :---: | :---: |")
            if b_nes.get("status") == "ok" and h_nes.get("status") == "ok":
                b_fps, h_fps = b_nes["fps"], h_nes["fps"]
                pct = ((h_fps - b_fps) / b_fps * 100.0) if b_fps > 0 else 0.0
                sign = "+" if pct >= 0 else ""
                b_cell = f"{b_fps:.1f} FPS ({b_nes['elapsed_ms']:.0f} ms)"
                h_cell = f"{h_fps:.1f} FPS ({h_nes['elapsed_ms']:.0f} ms)"
                d_cell = f"{sign}{pct:.1f}%"
                crc_match = (
                    "CRC match ✅"
                    if b_nes.get("hash") and b_nes.get("hash") == h_nes.get("hash")
                    else f"CRC `{b_nes.get('hash')}` → `{h_nes.get('hash')}`"
                )
                lines.append(
                    f"| `gba-tests/nes.gba` ({h_nes['frames']} frames) | {b_cell} | {h_cell} | {d_cell} ({crc_match}) |"
                )
            else:
                lines.append(
                    f"| `gba-tests/nes.gba` ({h_nes.get('frames', 0)} frames) | "
                    f"{b_nes.get('status')} | {h_nes.get('status')} | — |"
                )
        else:
            lines.append("| Benchmark | Result |")
            lines.append("| :--- | :---: |")
            if h_nes.get("status") == "ok":
                lines.append(
                    f"| `gba-tests/nes.gba` ({h_nes['frames']} frames) | "
                    f"{h_nes['fps']:.1f} FPS ({h_nes['elapsed_ms']:.0f} ms, CRC `{h_nes.get('hash')}`) |"
                )
            else:
                lines.append(
                    f"| `gba-tests/nes.gba` ({h_nes.get('frames', 0)} frames) | {h_nes.get('status')} |"
                )
        lines.append("")

    # Surface panic/timeout diagnostics if any suite failed
    diag_lines: list[str] = []
    for name, entry in (head.get("gba_tests") or {}).items():
        if entry.get("status") != "ok":
            diag_lines.append(f"- **gba-tests `{name}`** ({entry.get('status')}): `{entry.get('error', '')}`")
    for name, entry in (head.get("fuzzarm") or {}).items():
        if entry.get("status") != "ok":
            diag_lines.append(f"- **FuzzARM `{name}`** ({entry.get('status')}): `{entry.get('error', '')}`")
    for name, entry in (head.get("mgba_suites") or {}).items():
        if entry.get("status") != "ok":
            diag_lines.append(f"- **mGBA `{name}`** ({entry.get('status')}): `{entry.get('error', '')}`")
    for name, entry in (head.get("video_tests") or {}).items():
        if entry.get("status") != "ok":
            diag_lines.append(f"- **Video `{name}`** ({entry.get('status')}): `{entry.get('error', '')}`")
    for name, entry in (head.get("local_suites") or {}).items():
        if entry.get("status") != "ok":
            diag_lines.append(f"- **Local `{name}`** ({entry.get('status')}): `{entry.get('error', '')}`")
    if diag_lines:
        lines.append("<details>")
        lines.append("<summary>Diagnostics for non-passing suites</summary>")
        lines.append("")
        lines.extend(diag_lines)
        lines.append("")
        lines.append("</details>")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n", regressions


def compare_command(args: argparse.Namespace) -> int:
    base_arg, head_arg = args.compare
    head_data = json.loads(Path(head_arg).read_text(encoding="utf-8"))
    base_data = None
    if base_arg.lower() != "none" and Path(base_arg).is_file():
        base_data = json.loads(Path(base_arg).read_text(encoding="utf-8"))

    baseline_data = load_baseline(Path(args.baseline)) if args.baseline else None
    criterion_benchmarks = (
        load_criterion_benchmarks(Path(args.criterion_dir), args.criterion_noise_threshold)
        if args.criterion_dir
        else None
    )
    md, regressions = render_comparison(
        base_data,
        head_data,
        criterion_benchmarks=criterion_benchmarks,
        criterion_noise_threshold=args.criterion_noise_threshold,
        baseline=baseline_data,
    )
    if args.markdown_out:
        out_p = Path(args.markdown_out)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(md, encoding="utf-8")
    else:
        sys.stdout.write(md)

    if regressions:
        print(f"Regressions detected ({len(regressions)}):", file=sys.stderr)
        for r in regressions:
            print(f"  - {r}", file=sys.stderr)
        if args.fail_on_regression:
            return 1
    return 0


def report_command(args: argparse.Namespace) -> int:
    head_data = json.loads(Path(args.report).read_text(encoding="utf-8"))
    baseline_data = load_baseline(Path(args.baseline)) if args.baseline else None
    criterion_benchmarks = (
        load_criterion_benchmarks(Path(args.criterion_dir), args.criterion_noise_threshold)
        if args.criterion_dir
        else None
    )
    md, regressions = render_comparison(
        None,
        head_data,
        criterion_benchmarks=criterion_benchmarks,
        criterion_noise_threshold=args.criterion_noise_threshold,
        baseline=baseline_data,
    )
    if args.markdown_out:
        out_p = Path(args.markdown_out)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(md, encoding="utf-8")
    else:
        sys.stdout.write(md)
    if regressions:
        print(f"Regressions detected ({len(regressions)}):", file=sys.stderr)
        for r in regressions:
            print(f"  - {r}", file=sys.stderr)
        if args.fail_on_regression:
            return 1
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Automated test suite runner & before/after PR report generator."
    )
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--download-assets",
        action="store_true",
        help="Download and verify open-source Cult-of-GBA BIOS, mGBA Test Suite, and FuzzARM ROMs.",
    )
    mode.add_argument(
        "--run",
        action="store_true",
        help="Run headless GBA test suites (mGBA, Video, gba-tests, FuzzARM, optional local ROMs).",
    )
    mode.add_argument(
        "--compare",
        nargs=2,
        metavar=("BASE_JSON", "HEAD_JSON"),
        help="Compare base and head JSON results and emit a Markdown report.",
    )
    mode.add_argument(
        "--report",
        metavar="HEAD_JSON",
        help="Render a standalone Markdown report from a single JSON result file.",
    )

    # Asset download & shared asset cache options
    p.add_argument(
        "--assets-dir",
        help="Directory to store/cache bios.bin, suite.gba, and fuzzarm/ (also accepted by --run).",
    )

    # Run options
    p.add_argument("--inspect-bin", help="Path to gba-inspect binary.")
    p.add_argument("--suite", help="Path to mGBA suite.gba ROM.")
    p.add_argument("--bios", help="Path to open-source GBA BIOS binary.")
    p.add_argument("--gba-tests-dir", help="Path to external/gba-tests directory (jsmolka/gba-tests).")
    p.add_argument("--fuzzarm-dir", help="Path to cached DenSinH/FuzzARM ROM directory.")
    p.add_argument(
        "--armwrestler",
        help="Optional local path to a user-supplied armwrestler GBA ROM (excluded from CI auto-download).",
    )
    p.add_argument(
        "--only",
        help=(
            "Optional comma-separated subset of suites to run: "
            + ",".join(sorted(VALID_ONLY_SUITES))
        ),
    )
    p.add_argument("--nes-rom", help="Path to external/gba-tests/nes/nes.gba ROM.")
    p.add_argument("--nes-frames", type=int, default=1200, help="Frames for nes.gba throughput check.")
    p.add_argument("--out", help="Output JSON path for --run.")
    p.add_argument("--label", default="", help="Human-readable label for this run (e.g. base, head).")
    p.add_argument("--sha", default="", help="Git commit SHA associated with this run.")
    p.add_argument(
        "--jobs",
        type=int,
        default=min(4, os.cpu_count() or 1),
        help="Parallel worker count for headless suites.",
    )

    # Optional Cargo test summary ingestion
    p.add_argument("--run-cargo-in", help="Run cargo tests in this repository directory.")
    p.add_argument("--cargo-target-dir", help="Optional CARGO_TARGET_DIR when using --run-cargo-in.")
    p.add_argument("--cargo-arm7-log", help="Path to captured `cargo test -p arm7tdmi --lib --tests` log.")
    p.add_argument("--cargo-arm7-rc", type=int, default=None, help="Exit code of arm7tdmi cargo test.")
    p.add_argument("--cargo-core-log", help="Path to captured `cargo test -p rustboyadvance-core` log.")
    p.add_argument("--cargo-core-rc", type=int, default=None, help="Exit code of core cargo test.")
    p.add_argument("--cargo-arm7-doc-log", help="Path to captured `cargo test -p arm7tdmi --doc` log.")
    p.add_argument("--cargo-arm7-doc-rc", type=int, default=None, help="Exit code of arm7tdmi doctest.")

    # Compare / report options
    p.add_argument(
        "--baseline",
        help="Optional JSON baseline file (e.g. tests/ci_baseline.json) for known-failure & regression checks.",
    )
    p.add_argument(
        "--criterion-dir",
        help="Path to Criterion output directory (e.g. target/criterion) for statistical benchmark table.",
    )
    p.add_argument(
        "--criterion-noise-threshold",
        type=float,
        default=DEFAULT_CRITERION_NOISE_THRESHOLD,
        help="Fractional Criterion noise threshold for Improved/Regressed verdicts (default: 0.03).",
    )
    p.add_argument("--markdown-out", help="Output path for generated Markdown report.")
    p.add_argument(
        "--fail-on-regression",
        action="store_true",
        help="Exit non-zero if any deterministic correctness check regressed.",
    )
    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()

    if args.download_assets:
        if not args.assets_dir:
            parser.error("--download-assets requires --assets-dir")
        info = download_assets(Path(args.assets_dir))
        print(json.dumps(info, indent=2))
        return 0

    if args.run:
        missing = [
            f"--{flag}"
            for flag, val in [
                ("inspect-bin", args.inspect_bin),
                ("out", args.out),
            ]
            if not val
        ]
        if not args.bios and not args.assets_dir:
            missing.append("--bios (or --assets-dir)")
        if missing:
            parser.error(f"--run requires: {', '.join(missing)}")
        return run_suite_command(args)

    if args.compare:
        return compare_command(args)

    if args.report:
        return report_command(args)

    return 0


if __name__ == "__main__":
    sys.exit(main())
