# Headless Hardware & Accuracy Test Suites

`rustboyadvance-ng` runs automated hardware/CPU/PPU accuracy test suites headlessly via `gba-inspect` and `scripts/ci_test_suite.py` (Python 3 stdlib only; no third-party Python packages required).

## Quick Start (Run Locally)

### 1. Initialize git submodules

Required for `external/gba-tests` (`jsmolka/gba-tests`):

```bash
git submodule update --init --recursive
```

### 2. Download and verify pinned open-source test assets

Assets are cached in `~/.cache/rba-test-assets` (and never committed to git). Every pinned asset is integrity-checked by size, SHA-256 checksum, and GBA header complement check:

```bash
python3 scripts/ci_test_suite.py \
  --download-assets \
  --assets-dir ~/.cache/rba-test-assets
```

### 3. Build `gba-inspect` in release mode

```bash
cargo build --release -p gba-inspect
```

### 4. Run all CI suites locally

```bash
python3 scripts/ci_test_suite.py \
  --run \
  --inspect-bin target/release/gba-inspect \
  --assets-dir ~/.cache/rba-test-assets \
  --gba-tests-dir external/gba-tests \
  --label local \
  --out /tmp/rba-local.json

python3 scripts/ci_test_suite.py \
  --report /tmp/rba-local.json \
  --baseline tests/ci_baseline.json \
  --fail-on-regression
```

### 5. Run a single suite (fast iteration)

Use `--only` with any comma-separated subset of `mgba`, `video`, `gba-tests`, `fuzzarm`, `nes`, `local`:

```bash
# Run only FuzzARM (~1s)
python3 scripts/ci_test_suite.py \
  --run \
  --inspect-bin target/release/gba-inspect \
  --assets-dir ~/.cache/rba-test-assets \
  --only fuzzarm \
  --out /tmp/rba-fuzzarm.json

python3 scripts/ci_test_suite.py \
  --report /tmp/rba-fuzzarm.json \
  --baseline tests/ci_baseline.json \
  --fail-on-regression
```

### 6. Compare two commits (before vs after)

```bash
python3 scripts/ci_test_suite.py \
  --compare /tmp/base.json /tmp/head.json \
  --baseline tests/ci_baseline.json \
  --fail-on-regression
```

### 7. Run the CI harness unit tests

```bash
python3 -m unittest discover -s scripts -p "test_*.py" -v
```

---

## Honest Baselines & Regression Gating

`tests/ci_baseline.json` records the current baseline for pinned deterministic suites (`DenSinH/FuzzARM` and `jsmolka/gba-tests`):

- **Expected passing ROMs** must pass; any failure, panic, or timeout causes `--fail-on-regression` to exit non-zero.
- **Known baseline failures** are reported transparently in CI summaries and PR comments (never silently hidden). If a known-failing ROM regresses to a panic/timeout (or an earlier failing test index in `gba-tests`), CI fails.
- **Newly passing ROMs** are highlighted as `PASS ✅ *(newly fixed)*` and never fail CI.

---

## External Test Suite Provenance & Licensing

Public CI only downloads and runs test assets with clear, verified open-source licenses. Proprietary or unlicensed ROMs are **never** committed or auto-downloaded.

| Suite | Upstream | Pinned Ref / Source | License | CI Status |
| :--- | :--- | :--- | :--- | :--- |
| **Cult-of-GBA Replacement BIOS** | `Cult-of-GBA/BIOS` | Commit `61158c3ca38e5742425c65ae3d7080c02f59df57` (`bios.bin`, SHA-256 verified) | **MIT** | Auto-downloaded & cached |
| **mGBA Test Suite** | `mgba-emu/suite` | `https://s3.amazonaws.com/mgba/suite-latest.zip` (`suite.gba`, header verified) | **MPL-2.0** | Auto-downloaded & cached |
| **jsmolka GBA Tests** | `jsmolka/gba-tests` | Git submodule `external/gba-tests` | **MIT** | Checked out via submodule |
| **FuzzARM** | `DenSinH/FuzzARM` | Commit `a675329cd57da48e3e406216ba2d79dd7e09ee20` (5 ROMs, per-ROM SHA-256 verified) | **GPL-3.0** | Auto-downloaded & cached |
| **In-repo C Regression ROMs** | `tests/roms/*.c` | Built with devkitPro; tested by `core/tests/regression_*.rs` | **MIT** | Committed in repo |
| **armwrestler** | `mic-/armwrestler`, `destoer/armwrestler-gba-fixed` | — | **Unlicensed / All Rights Reserved** (no `LICENSE` file or grant in upstream or forks) | **Excluded** from CI auto-download; optional local `--armwrestler <path>` |

### Running User-Supplied Local ROMs (Optional)

If you have a local copy of `armwrestler` for GBA, you can pass it directly to `--run` without modifying any tracked files:

```bash
python3 scripts/ci_test_suite.py \
  --run \
  --inspect-bin target/release/gba-inspect \
  --assets-dir ~/.cache/rba-test-assets \
  --only local \
  --armwrestler /path/to/local/armwrestler.gba \
  --out /tmp/rba-local-only.json
```

When omitted (the default in CI), `--armwrestler` is skipped cleanly.
