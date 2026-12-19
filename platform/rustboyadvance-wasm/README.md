# RustBoyAdvance WebAssembly PWA

Installable iOS Safari and desktop Progressive Web App for `rustboyadvance-core` compiled to WebAssembly.

## Features

- Single-threaded WebAssembly (`wasm-pack --target web --release`) with Vite + TypeScript frontend.
- Offline-capable Service Worker precaching the app shell, `.wasm`, `audio-worklet.js`, manifest, and opaque PNG icons.
- iOS Safari standalone PWA support (`viewport-fit=cover`, safe-area insets, portrait & landscape handheld layouts, multi-touch D-pad with diagonal thumb sliding).
- Bluetooth gamepad support (`navigator.getGamepads()` polled every frame, D-pad + left stick deadzone, auto-hide virtual controls, customizable button mapping with DualSense/iOS `Select` remap).
- iOS Web Audio playback via `AudioWorklet` ring buffer, `navigator.audioSession.type = 'playback'`, silent-switch unlock, and `visibilitychange` suspend/resume.
- IndexedDB storage for GBA BIOS, `.gba`/`.zip` ROM library, automatic `.sav` backup persistence (SRAM/Flash/EEPROM), `.sav` import/export, and 3 quick save-state slots.

## Local Build & Development

1. Build the WebAssembly package:

```bash
wasm-pack build platform/rustboyadvance-wasm --target web --release
```

2. Install frontend dependencies, run unit tests, and start Vite:

```bash
cd platform/rustboyadvance-wasm/app
npm install
npm test
npm run dev
```

3. Production build & preview:

```bash
npm run build
npm run preview
```
