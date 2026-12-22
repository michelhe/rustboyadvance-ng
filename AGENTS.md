# AGENTS.md — `rustboyadvance-ng`

Guidelines for AI coding agents working in `rustboyadvance-ng`.

---

## 1. Governance & PR Lifecycle

- **The repository maintainer is the sole gate** for PR merges, CI workflow approvals, production deployments, and applying or removing deployment labels such as `force-deploy-webapp` (which deploys a PR preview to `gh-pages` via `.github/workflows/deploy.yml`).
  - Open PRs only; never merge, deploy, or add `force-deploy-webapp` without explicit maintainer approval.
- **Own your open PRs until merged or closed.**
  - Monitor CI checks and maintainer review comments.
  - Perform a self-code review before requesting review, address every review comment with a focused commit, re-run verification, and reply concisely with the fixing commit SHA.
- **Conserve GitHub Actions CI.**
  - Avoid push churn and redundant stack syncs while base or CI PRs are still merging. Batch base merges first, verify CI on one PR, then sync once.

---

## 2. Public Hygiene & Legal Constraints

- **Never include or reference commercial game ROMs, copyrighted titles/backups, proprietary GBA BIOS binaries, or local filesystem paths** (e.g., `C:\Users\...`, `D:\...`, `/home/...`) in code, tests, CLI defaults, commit messages, PR titles, PR bodies, or CI workflows.
- Public tests and CI may only use open-source/public assets:
  - `mgba-emu/suite` (MPL-2.0)
  - `Cult-of-GBA/BIOS` (MIT)
  - `external/gba-tests` (`jsmolka/gba-tests`, MIT)
  - `DenSinH/FuzzARM` (GPL-3.0, pinned commit + SHA-256 cached by `scripts/ci_test_suite.py`)
  - Synthetic or devkitPro C regression ROMs committed under `tests/roms/`
- Never include ROM binaries in exported Debug Info bundles.

---

## 3. Repository Layout & Workspace Setup

Workspace crates (Rust 2024 edition, `stable` toolchain per `rust-toolchain.toml`):
- `arm7tdmi/` — ARM7TDMI CPU core, decoder LUTs, memory traits
- `core/` — GBA system (`SysBus`, `Gpu`, `DmaController`, `IoDevices`, `Scheduler`, `SoundController`, `Cartridge`, savestates, `inspect`)
- `utils/` — shared primitives (`Shared`, audio ring buffer)
- `tools/gba-inspect/` — headless CLI inspection and deterministic replay harness
- `platform/rustboyadvance-wasm/` — `wasm-bindgen` bindings and Vite + TypeScript iOS Safari PWA (`platform/rustboyadvance-wasm/app/`)
- `platform/rustboyadvance-sdl2/`, `platform/rustboyadvance-libretro/`, `platform/rustboyadvance-jni/`, `platform/rustboyadvance-term/`, `fps_bench/`

Workspace setup & scoping:
- **Initialize git submodules** in any fresh clone or git worktree before running tests or benchmarks (required for `external/gba-tests`):
  ```bash
  git submodule update --init --recursive
  ```
- **Keep changes tightly scoped**: avoid touching unrelated subsystems or active refactors in other open PRs when a change does not require it.

---

## 4. Rust Code Style, Safety & Architecture

- **Write idiomatic Rust 2024 and prefer established workspace libraries.**
  - Use `serde` / `serde_json` for JSON serialization and parsing — never hand-roll JSON formatting or ad-hoc string matching in production code or tests.
  - Implement `Default` with real GBA hardware reset defaults rather than duplicating struct literals at construction sites.
  - Reuse existing helpers instead of duplicating file-loading, parsing, or bus-access logic.
- **No legacy savestate compatibility before v1.**
  - Do not add legacy savestate shims or backwards-compatibility fallback decoders when evolving `SaveState`; decode `SaveState` directly until v1.
- **No `&mut` aliasing UB (critical under `wasm32 --release` / LLVM `noalias` and LTO).**
  - Never introduce raw back-pointers (e.g., `WeakPointer`) that alias a live `&mut` reference across `Arm7tdmiCore`, `SysBus`, `Bios`, `IoDevices`, or `DmaController`.
  - Pass `Copy` bus snapshots (such as `CpuBusState` via `MemoryInterface::load_{8,16,32}_cpu`) or use disjoint struct-field borrows.
  - Do not use `static mut` for per-emulator instance state (causes data races in parallel tests); store state on `GameBoyAdvance`.
- **Formatting & lints:**
  - Run `rustfmt --edition 2024 --check` on every Rust file you modify (do not reformat unrelated files).
  - Run `cargo clippy -- -D warnings` on touched crates with zero new warnings.
- **Performance discipline:**
  - Investigate any Criterion regression on `arm7tdmi`/`core` hot paths before requesting review or merge.

---

## 5. Emulation Proof, Prioritization & Determinism

- **PR gate & prioritization (measurable impact first):**
  - The ideal gate for an emulation bugfix PR is either:
    1. Confirming a reproducible divergence in this emulator against a more mature open-source reference emulator (**mGBA** or **NanoBoyAdvance**), **or**
    2. Demonstrating a real, observable software bug being resolved (keeping copyrighted titles, ROMs, and local paths out of public commits and PRs).
  - Every PR must define **measurable, observable success criteria** (e.g., a regression test or open-source suite score that improves, a verified pixel/register/timing divergence closed against mGBA or NanoBoyAdvance, a crash/hang fixed, or a statistically significant Criterion improvement).
  - **Be pragmatic:** do not spend time on theoretical or obscure edge cases that impact nothing real. Even mature emulators like mGBA have many known bugs and quirks that are not worth fixing; prioritize issues that break real software or show concrete divergence from mature emulators.
- **Check `git blame` / `git log` before changing existing logic:**
  - Before replacing, deleting, or bypassing existing logic in a bugfix or refactor, run `git blame` / `git log` on the modified lines to understand why the code was written that way and verify no prior issue fix is regressed.
- **Prove changes work through actual emulation:**
  - Compiling or passing isolated unit tests is not sufficient for emulation or runtime changes. Demonstrate real end-to-end execution via `gba-inspect`, the compiled `wasm32 --release` binary (`scripts/test_wasm.mjs`), or deterministic replay (`--state` + `--inputs` + `FRAMEBUFFER_SHA256`), and report concrete before/after results (test suite scores, pixel diffs, register/memory state, or Criterion benchmark deltas).
- **Regression tests grounded in hardware specifications:**
  - Every hardware or emulation bugfix should include a regression test proving documented architecture behavior — verified failing before the fix and passing after.
  - For CPU/GPU/bus/timer/DMA bugs, prefer a minimal devkitPro C regression ROM in `tests/roms/<name>.c` (compiled to `.gba`) paired with an **isolated** integration test `core/tests/regression_<name>.rs` importing `mod common;` (`core/tests/common/mod.rs`), so independent PRs never conflict on test registration.
  - Cite authoritative documentation in a `## References` section: live-verified **GBATEK** anchors (`https://problemkaputt.de/gbatek.htm#<anchor>`) and, for ARM7TDMI internals, the **ARM7TDMI Technical Reference Manual (`DDI 0029E`)** section. Never guess or fabricate anchor IDs; note known spec errata explicitly where hardware differs.
- **Cross-check against open-source accurate emulators:**
  - When hardware behavior or edge cases are subtle or underspecified in docs, compare against established open-source accurate GBA emulators (**mGBA**, **NanoBoyAdvance**) and open-source hardware test suites (`mgba-emu/suite`, `jsmolka/gba-tests`).
- **Deterministic save/restore & replay invariants (`core/src/gba.rs`, `core/src/sched.rs`, `core/src/bios.rs`):**
  - `SaveState` must preserve `overshoot`, `bios_last_opcode`, and full CPU, scheduler, IO, cartridge, and RAM state.
  - `Scheduler` `Event` ordering must remain total (`(time, event_type)`) so equal-timestamp events pop identically across save/restore.
  - In `from_saved_state` and `restore_state`, rewire `io_devs` before connecting `scheduler`, call `gpu.sync_front_buffer()`, and re-apply `sysbus.on_waitcnt_written(io_devs.waitcnt)`.
  - Preserve frame-overshoot compensation (`cycles_to_run = CYCLES_FULL_REFRESH.saturating_sub(self.overshoot)`, `self.overshoot = cycles_ran.saturating_sub(cycles_to_run)`) and double-buffered PPU presentation (`front_buffer`) so frames stay synchronized and tear-free.
  - Keep `core/tests/replay_determinism.rs` and `tools/gba-inspect/tests/replay_e2e.rs` bit-exact. Visual/presentation effects must never mutate the emulator framebuffer or alter `framebuffer_sha256()`.
  - Known limitation: cartridges with a live RTC read host wall-clock time (`chrono::Local::now()`).

---

## 6. WebAssembly & iOS Safari PWA Constraints (`platform/rustboyadvance-wasm/`)

- **Build & asset paths:** Single-threaded `wasm-pack --target web --release` + Vite + TypeScript using relative `./` asset URLs so both GitHub Pages subpath deployments and local dev work.
- **Zero stuck inputs on iOS/macOS Safari:**
  - Attach pointer move/up/cancel listeners on `window` and reconcile active touch pointers against `TouchEvent.touches` on `touchend`/`touchcancel`.
  - Ignore `Meta`/`Ctrl`/`Alt` shortcut chords in keyboard handlers and call `releaseAllInputs()` on `blur`, `visibilitychange` (hidden), `pagehide`, `orientationchange`, pause, modal open, fullscreen exit, and gamepad disconnect.
- **Mode precedence & shared replay buffer:**
  - Maintain `Rewind > Pause / Menu / Library > Fast-Forward > Normal`.
  - Debug replay and gameplay rewind share the single `RollingReplayBuffer` under the configured RAM cap; do not introduce parallel recording buffers.
- **iOS Safari file picking & MIME handling:**
  - Omit `accept` on `<input type="file">` so iOS Files UTI filtering does not grey out `.gba`, `.zip`, or `.sav` across iCloud Drive, Google Drive, or SMB shares.
  - Sniff files by magic bytes / GBA header content rather than trusting `file.type`.
  - Reset `input.value = ''` in `finally` *after* async reads complete so iOS FileProvider security-scoped handles stay valid.
  - Ignore macOS `__MACOSX/` and `._*` ZIP entries.
- **Rendering, fullscreen, audio & offline updates on iOS Safari:**
  - Keep `<canvas>` 2D (avoid WebGL context limits and background context loss) and prefer GPU-composited CSS effects over per-pixel CPU loops; respect `@media (prefers-reduced-motion: reduce)`.
  - Preserve the `ios-immersive` fullscreen fallback where iPhone Safari lacks `Element.requestFullscreen()`.
  - Keep `AudioWorklet` ring-buffer playback with user-gesture unlock, `navigator.audioSession.type = 'playback'`, and smooth gain ramps on mute/rewind/fast-forward.
  - Register Service Workers with `updateViaCache: 'none'` and fetch updates with `{ cache: 'no-cache' }` plus offline fallback so standalone iOS PWAs refresh cleanly on new deploys.

---

## 7. Testing & CI Expectations

Run the checks relevant to the crates you touch before opening or updating a PR:

- **Core / CPU / GPU / CLI (Rust):**
  ```bash
  cargo test -p arm7tdmi --lib --tests
  cargo test -p rustboyadvance-core
  cargo test -p gba-inspect
  cargo check -p rustboyadvance-core --features debugger
  cargo clippy -p arm7tdmi -p rustboyadvance-core --lib --tests -- -D warnings
  ```
- **WASM release binary (when touching `core/`, `arm7tdmi/`, or `platform/rustboyadvance-wasm/`):**
  ```bash
  wasm-pack build platform/rustboyadvance-wasm --target nodejs --release --out-dir /tmp/wasm-pkg
  node scripts/test_wasm.mjs --pkg-dir /tmp/wasm-pkg --regression-roms-dir tests/roms
  ```
- **PWA frontend (when touching `platform/rustboyadvance-wasm/app/`):**
  ```bash
  wasm-pack build platform/rustboyadvance-wasm --target web --release
  cd platform/rustboyadvance-wasm/app && npm test && npm run build
  ```
- **Headless accuracy suites (local run, see [tests/README.md](tests/README.md)):**
  ```bash
  python3 scripts/ci_test_suite.py --download-assets --assets-dir ~/.cache/rba-test-assets
  cargo build --release -p gba-inspect
  python3 scripts/ci_test_suite.py --run --inspect-bin target/release/gba-inspect --assets-dir ~/.cache/rba-test-assets --gba-tests-dir external/gba-tests --out /tmp/rba-suite.json
  python3 scripts/ci_test_suite.py --report /tmp/rba-suite.json --baseline tests/ci_baseline.json --fail-on-regression
  python3 -m unittest discover -s scripts -p "test_*.py" -v
  ```
- **GitHub Actions workflows:**
  - `.github/workflows/test-suite.yml` runs CI harness unit tests, Cargo tests, `jsmolka/gba-tests`, `DenSinH/FuzzARM`, `mgba-emu/suite` (plus video pixel-diff tests), Criterion statistical benchmarks (informational, ±3% noise threshold), posts a sticky PR comparison report, and runs the parallel `wasm-test-suite` job.
  - `.github/workflows/deploy.yml` builds and deploys the PWA to `gh-pages` on push to `master` (or PR preview only when the maintainer applies `force-deploy-webapp`).
  - `.github/workflows/build.yml` builds desktop and Android artifacts.
  - Note: GitHub Actions `shell: bash` runs with `-e -o pipefail`; steps capturing informational exit codes must explicitly run `set +e`.

---

## 8. Branch, Commit & PR Conventions

- **Base branch & linear history:** Target `master`. Keep commits clean and atomic so history can be rebased/fast-forwarded linearly into `master`.
- **Branch names:** Descriptive topic branches (e.g., `feat/<topic>`, `fix/<topic>`, `docs/<topic>`, or scoped prefixes matching the subsystem).
- **Conflict-driven PR structure:**
  - Default to standalone PRs targeting `master`.
  - Only form stacked PRs (`gh stack`) when commits have real hunk or semantic dependencies (verify with `git merge-tree --write-tree`).
- **Titles & descriptions:**
  - Use conventional prefixes (`feat(scope):`, `fix(scope):`, `ci(scope):`, `docs:`, or `BUGFIX(cpu|gpu):`, `PERF(cpu|gpu):`, `CHORE(...):`) and strip internal tracking tags from PR titles.
  - Write clean Markdown PR descriptions (`## Summary`, `## Changes`, `## Verification`, plus `## References` for hardware fixes and an iOS Safari manual checklist for PWA UI changes). Do not dump raw hard-wrapped commit messages verbatim.
  - On Windows PowerShell, always write UTF-8 PR bodies to a file and pass `--body-file` to `gh pr create` / `gh pr edit` to avoid backtick/NUL truncation.
