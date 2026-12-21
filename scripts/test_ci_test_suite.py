#!/usr/bin/env python3
"""Unit tests for scripts/ci_test_suite.py (stdlib unittest only)."""

from __future__ import annotations

import copy
import json
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
sys.path.insert(0, str(SCRIPTS_DIR))

import ci_test_suite as cts  # noqa: E402


def _make_fuzzarm_ewram(
    marker: bytes,
    opcode: str,
    init_words: tuple[int, int, int, int],
    got_words: tuple[int, int, int, int],
    exp_words: tuple[int, int, int, int],
) -> dict[int, int]:
    op_bytes = opcode.encode("ascii").ljust(12, b" ")[:12]
    buf = marker + op_bytes + struct.pack("<12I", *init_words, *got_words, *exp_words)
    assert len(buf) == 64
    return {cts.FUZZARM_EWRAM_ADDR + i: b for i, b in enumerate(buf)}


def _sample_payload(*, include_fuzzarm: bool = True) -> dict:
    fuzzarm = (
        {
            "ARM_DataProcessing": {"status": "ok", "passed": True, "failed_mode": None, "failed_opcode": None, "failure_summary": None, "failure_detail": None, "elapsed_ms": 850.0},
            "ARM_Any": {"status": "ok", "passed": False, "failed_mode": "ARM", "failed_opcode": "umull", "failure_summary": "ARM umull (CPSR 0x00000000!=0x10000000)", "failure_detail": {}, "elapsed_ms": 120.0},
            "THUMB_DataProcessing": {"status": "ok", "passed": True, "failed_mode": None, "failed_opcode": None, "failure_summary": None, "failure_detail": None, "elapsed_ms": 840.0},
            "THUMB_Any": {"status": "ok", "passed": True, "failed_mode": None, "failed_opcode": None, "failure_summary": None, "failure_detail": None, "elapsed_ms": 860.0},
            "FuzzARM": {"status": "ok", "passed": False, "failed_mode": "ARM", "failed_opcode": "umull", "failure_summary": "ARM umull (CPSR 0x00000000!=0x10000000)", "failure_detail": {}, "elapsed_ms": 115.0},
        }
        if include_fuzzarm
        else None
    )
    fuzzarm_totals = {"passed": 3, "failed": 2, "errors": 0, "total": 5} if include_fuzzarm else None
    assets = {
        "bios": f"Cult-of-GBA/BIOS@{cts.BIOS_COMMIT[:10]} (MIT)",
        "bios_sha256": cts.BIOS_EXPECTED_SHA256,
        "suite": "mgba-emu/suite (MPL-2.0)",
        "suite_sha256": "0" * 64,
        "gba_tests": "jsmolka/gba-tests (MIT)",
    }
    if include_fuzzarm:
        assets["fuzzarm"] = f"{cts.FUZZARM_REPO}@{cts.FUZZARM_COMMIT[:10]} ({cts.FUZZARM_LICENSE})"
    return {
        "schema_version": 2,
        "label": "test",
        "sha": "481dd60",
        "elapsed_total_s": 3.0,
        "assets": assets,
        "gba_tests": {
            "arm": {"status": "ok", "passed": True, "failed_test": 0, "section": None, "elapsed_ms": 40.0},
            "thumb": {"status": "ok", "passed": True, "failed_test": 0, "section": None, "elapsed_ms": 40.0},
            "memory": {"status": "ok", "passed": True, "failed_test": 0, "section": None, "elapsed_ms": 40.0},
            "nes": {"status": "ok", "passed": True, "failed_test": 0, "section": None, "elapsed_ms": 40.0},
            "bios": {"status": "ok", "passed": False, "failed_test": 2, "section": None, "elapsed_ms": 40.0},
            "unsafe": {"status": "ok", "passed": True, "failed_test": 0, "section": None, "elapsed_ms": 40.0},
            "save/sram": {"status": "ok", "passed": False, "failed_test": 4, "section": None, "elapsed_ms": 40.0},
            "save/flash64": {"status": "ok", "passed": False, "failed_test": 4, "section": None, "elapsed_ms": 40.0},
            "save/flash128": {"status": "ok", "passed": False, "failed_test": 4, "section": None, "elapsed_ms": 40.0},
            "save/none": {"status": "ok", "passed": False, "failed_test": 1, "section": None, "elapsed_ms": 40.0},
        },
        "gba_tests_totals": {"passed": 5, "total": 10},
        "fuzzarm": fuzzarm,
        "fuzzarm_totals": fuzzarm_totals,
        "mgba_suites": {
            "Shifter": {"status": "ok", "passed": 140, "total": 140, "elapsed_ms": 100.0},
            "Carry": {"status": "ok", "passed": 93, "total": 93, "elapsed_ms": 100.0},
        },
        "mgba_totals": {"passed": 233, "total": 233, "suites_ok": 2, "suites_total": 2},
        "video_tests": {
            "Basic Mode 3": {"status": "ok", "diff_pixels": 0, "total_pixels": 38400, "exact_match": True, "elapsed_ms": 100.0},
        },
        "video_totals": {"exact_matches": 1, "tests_total": 1, "total_diff_pixels": 0},
        "nes_benchmark": None,
        "cargo_tests": None,
    }


class TestFuzzArmParsing(unittest.TestCase):
    def test_parse_zero_ewram_is_no_failure(self) -> None:
        mem = {cts.FUZZARM_EWRAM_ADDR + i: 0 for i in range(64)}
        parsed = cts.parse_fuzzarm_ewram(mem)
        self.assertEqual(parsed, {"failed": False})

    def test_parse_arm_cpsr_failure(self) -> None:
        mem = _make_fuzzarm_ewram(
            b"AAAA",
            "umull",
            (0x003B4958, 0x20827471, 0xAD0000A1, 0xD0000000),
            (0x36173FD8, 0x00078761, 0, 0x00000000),
            (0x36173FD8, 0x00078761, 0, 0x10000000),
        )
        parsed = cts.parse_fuzzarm_ewram(mem)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertTrue(parsed["failed"])
        self.assertEqual(parsed["mode"], "ARM")
        self.assertEqual(parsed["opcode"], "umull")
        self.assertEqual(parsed["summary"], "ARM umull (CPSR 0x00000000!=0x10000000)")

    def test_parse_thumb_register_and_cpsr_failure(self) -> None:
        mem = _make_fuzzarm_ewram(
            b"TTTT",
            "strh/ldrsh",
            (0x1, 0x2, 0x3, 0x0),
            (0x0000FFFF, 0x00008001, 0, 0x00000000),
            (0x0000FFFF, 0xFFFF8001, 0, 0x80000000),
        )
        parsed = cts.parse_fuzzarm_ewram(mem)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["mode"], "THUMB")
        self.assertEqual(parsed["opcode"], "strh/ldrsh")
        self.assertIn("r4 0x00008001!=0xffff8001", parsed["summary"])
        self.assertIn("CPSR 0x00000000!=0x80000000", parsed["summary"])

    def test_parse_short_dump_returns_none(self) -> None:
        self.assertIsNone(cts.parse_fuzzarm_ewram({cts.FUZZARM_EWRAM_ADDR: 0x41}))


class TestManifestAndBaseline(unittest.TestCase):
    def test_fuzzarm_manifest_pinned_and_valid(self) -> None:
        self.assertRegex(cts.FUZZARM_COMMIT, r"^[0-9a-f]{40}$")
        self.assertEqual(cts.FUZZARM_LICENSE, "GPL-3.0")
        self.assertIn(cts.FUZZARM_COMMIT, cts.FUZZARM_BASE_URL)
        self.assertEqual(len(cts.FUZZARM_ROMS), 5)
        for name, filename, size, sha in cts.FUZZARM_ROMS:
            self.assertTrue(name)
            self.assertTrue(filename.endswith(".gba"))
            self.assertGreater(size, 0xC0)
            self.assertRegex(sha, r"^[0-9a-f]{64}$")

    def test_repo_baseline_file_matches_manifest(self) -> None:
        baseline = cts.load_baseline(REPO_ROOT / "tests" / "ci_baseline.json")
        assert baseline is not None
        fa = baseline["fuzzarm"]
        self.assertEqual(fa["commit"], cts.FUZZARM_COMMIT)
        manifest_names = {name for name, _, _, _ in cts.FUZZARM_ROMS}
        listed = set(fa["expected_pass"]) | set(fa["known_failures"].keys())
        self.assertEqual(listed, manifest_names)
        self.assertFalse(set(fa["expected_pass"]) & set(fa["known_failures"].keys()))


class TestRegressionDetection(unittest.TestCase):
    def setUp(self) -> None:
        self.baseline = cts.load_baseline(REPO_ROOT / "tests" / "ci_baseline.json")

    def test_compare_unchanged_baseline_has_zero_regressions(self) -> None:
        base = _sample_payload()
        head = _sample_payload()
        md, regs = cts.render_comparison(base, head, baseline=self.baseline)
        self.assertEqual(regs, [])
        self.assertIn("#### FuzzARM", md)
        self.assertIn("known baseline", md)
        self.assertIn("**3/5 passed**", md)

    def test_compare_fuzzarm_pass_to_fail_is_regression(self) -> None:
        base = _sample_payload()
        head = _sample_payload()
        head["fuzzarm"]["THUMB_Any"] = {
            "status": "ok",
            "passed": False,
            "failed_mode": "THUMB",
            "failed_opcode": "add",
            "failure_summary": "THUMB add (r4 0x00000001!=0x00000002)",
            "failure_detail": {},
            "elapsed_ms": 100.0,
        }
        head["fuzzarm_totals"] = {"passed": 2, "failed": 3, "errors": 0, "total": 5}
        md, regs = cts.render_comparison(base, head, baseline=self.baseline)
        self.assertEqual(len(regs), 1)
        self.assertIn("FuzzARM `THUMB_Any`", regs[0])
        self.assertIn("**REGRESSED** 🔴", md)

    def test_compare_fuzzarm_known_failure_to_panic_is_regression(self) -> None:
        base = _sample_payload()
        head = _sample_payload()
        head["fuzzarm"]["ARM_Any"] = {
            "status": "panic",
            "passed": False,
            "error": "index out of bounds",
            "elapsed_ms": 50.0,
        }
        md, regs = cts.render_comparison(base, head, baseline=self.baseline)
        self.assertEqual(len(regs), 1)
        self.assertIn("PANIC", regs[0])
        self.assertIn("💥 PANIC", md)

    def test_compare_fuzzarm_newly_fixed_is_celebrated_not_regression(self) -> None:
        base = _sample_payload()
        head = _sample_payload()
        for rom in ("ARM_Any", "FuzzARM"):
            head["fuzzarm"][rom] = {
                "status": "ok",
                "passed": True,
                "failed_mode": None,
                "failed_opcode": None,
                "failure_summary": None,
                "failure_detail": None,
                "elapsed_ms": 900.0,
            }
        head["fuzzarm_totals"] = {"passed": 5, "failed": 0, "errors": 0, "total": 5}
        md, regs = cts.render_comparison(base, head, baseline=self.baseline)
        self.assertEqual(regs, [])
        self.assertIn("+2 FuzzARM", md)
        self.assertIn("**FIXED** 🟢", md)
        self.assertIn("*(newly fixed)*", md)

    def test_compare_pr_compat_when_base_predates_fuzzarm(self) -> None:
        base = _sample_payload(include_fuzzarm=False)
        head = _sample_payload(include_fuzzarm=True)
        md, regs = cts.render_comparison(base, head, baseline=self.baseline)
        self.assertEqual(regs, [])
        self.assertIn("#### FuzzARM", md)

        # Even if base predates FuzzARM, baseline catches a regression on an expected-pass ROM
        head_bad = copy.deepcopy(head)
        head_bad["fuzzarm"]["ARM_DataProcessing"]["passed"] = False
        head_bad["fuzzarm"]["ARM_DataProcessing"]["failure_summary"] = "ARM adc (CPSR 0x0!=0x20000000)"
        _, regs_bad = cts.render_comparison(base, head_bad, baseline=self.baseline)
        self.assertEqual(len(regs_bad), 1)
        self.assertIn("ARM_DataProcessing", regs_bad[0])

    def test_report_with_baseline_and_cli_exit_codes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rba-ci-test-") as td:
            td_path = Path(td)
            ok_json = td_path / "ok.json"
            bad_json = td_path / "bad.json"
            fixed_json = td_path / "fixed.json"

            ok_data = _sample_payload()
            bad_data = _sample_payload()
            bad_data["fuzzarm"]["THUMB_DataProcessing"] = {
                "status": "ok",
                "passed": False,
                "failed_mode": "THUMB",
                "failed_opcode": "sbc",
                "failure_summary": "THUMB sbc (r4 0x0!=0x1)",
                "failure_detail": {},
                "elapsed_ms": 90.0,
            }
            fixed_data = _sample_payload()
            fixed_data["fuzzarm"]["ARM_Any"]["passed"] = True
            fixed_data["fuzzarm"]["ARM_Any"]["failure_summary"] = None

            ok_json.write_text(json.dumps(ok_data), encoding="utf-8")
            bad_json.write_text(json.dumps(bad_data), encoding="utf-8")
            fixed_json.write_text(json.dumps(fixed_data), encoding="utf-8")

            baseline_arg = str(REPO_ROOT / "tests" / "ci_baseline.json")

            # Unchanged baseline -> exit 0
            r_ok = subprocess.run(
                [sys.executable, str(SCRIPTS_DIR / "ci_test_suite.py"), "--report", str(ok_json), "--baseline", baseline_arg, "--fail-on-regression"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(r_ok.returncode, 0, r_ok.stderr)

            # Newly fixed known failure -> exit 0 and highlighted
            r_fix = subprocess.run(
                [sys.executable, str(SCRIPTS_DIR / "ci_test_suite.py"), "--report", str(fixed_json), "--baseline", baseline_arg, "--fail-on-regression"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(r_fix.returncode, 0, r_fix.stderr)
            self.assertIn("*(newly fixed)*", r_fix.stdout)

            # Simulated regression -> exit 1
            r_bad = subprocess.run(
                [sys.executable, str(SCRIPTS_DIR / "ci_test_suite.py"), "--report", str(bad_json), "--baseline", baseline_arg, "--fail-on-regression"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(r_bad.returncode, 1)
            self.assertIn("THUMB_DataProcessing", r_bad.stderr)

            # Compare ok vs bad -> exit 1
            r_cmp = subprocess.run(
                [sys.executable, str(SCRIPTS_DIR / "ci_test_suite.py"), "--compare", str(ok_json), str(bad_json), "--baseline", baseline_arg, "--fail-on-regression"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(r_cmp.returncode, 1)
            self.assertIn("THUMB_DataProcessing", r_cmp.stderr)

    def test_only_parser_validation(self) -> None:
        self.assertEqual(cts.parse_only_suites("fuzzarm,gba-tests"), {"fuzzarm", "gba-tests"})
        self.assertIsNone(cts.parse_only_suites(None))
        with self.assertRaises(ValueError):
            cts.parse_only_suites("fuzzarm,nonexistent")

    def test_cli_optional_local_flags(self) -> None:
        parser = cts.build_parser()
        args = parser.parse_args(["--report", "dummy.json"])
        self.assertIsNone(args.armwrestler)


if __name__ == "__main__":
    unittest.main()
