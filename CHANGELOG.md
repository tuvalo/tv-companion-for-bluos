# Changelog

All notable changes to **TV Companion for BluOS** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] - 2026-12-30

### Added
- **LG webOS Stable Release (`.ipk`):** Promotes the `1.2.0` core improvements to stable for LG webOS TVs, including multi-BluOS device discovery & player switcher popover, smart 4-tier LAN subnet discovery with scan deduplication, Radio Paradise track/mix metadata parsing, and Album Deep-Dive Wikipedia/Search Grounding hardening.
- *(Samsung Tizen `.wgt` remains in beta and continues to be published in pre-releases such as `v1.2.0-beta.2` while real-device testing finishes.)*

### Changed
- **License:** Switched to the **PolyForm Noncommercial License 1.0.0** (source-available, non-commercial use only).

## [1.2.0-beta.2] - 2026-12-29

### Fixed
- **Radio Paradise Track Metadata & Source Badge (`js/bluos.js`, `js/ui.js`):** Parse Radio Paradise streams properly by extracting track title (`<name>` / `<title2>`), `<artist>`, and `<album>` while treating `<title1>` as the mix/station name; display the active mix in the top-bar source badge (`Radio Paradise — <Mix>`) and Signal Path source node.

## [1.2.0-beta.1] - 2026-12-29

### Added
- **Samsung Tizen 5.0+ TV Support (Beta):** Platform abstraction (`js/platform.js`), Tizen remote media key registration (`10252`/`10233`/`10232`) and Return (`10009`) handling, native screensaver lock & app exit hooks, `tizen/config.xml` (`required_version="5.0"`), and pure-Node `.wgt` packaging (`npm run build:tizen`) for sideloading via Apps2Samsung.
- **Samsung D-Pad Navigation & Exit Prompt (`js/tizen-nav.js`):** Clean listening default (`◀/▶` views, `▲/▼` scroll), `OK` selection highlight mode with geometric spatial navigation, scoped arrow navigation in modals, 15 s OLED idle auto-clear, and root `Back` exit confirmation dialog.
- **Platform-Specific Onboarding & Settings:** Samsung SmartThings keyboard instructions/QR codes and 4-step wizard on Tizen (LG ThinQ & 5-step Dev Renewal unchanged on LG webOS), plus a read-only Diagnostics line in Settings Section 5.
- **Smart 4-Tier LAN Subnet Discovery:** Resolves subnets in order via Tizen `webapis.network.getIp()`, LG webOS Luna `connectionmanager`, `scripts/serve.js` `GET /api/network-info`, and a parallel `800 ms` `redirect: 'manual'` gateway probe fallback.
- **Older Smart TV Compatibility:** Guarded `Promise.allSettled` / `Promise.prototype.finally` polyfills, `XMLHttpRequest` timeout/abort fallback without `AbortController`, CSS fallbacks for `clamp()`/`min()`/`max()`/`gap`/`inset`/`:has()`/`:where()`/`:is()` (including `html.no-flex-gap` and split `:popover-open` fallback).

### Fixed
- **Duplicate LAN Scans:** Deduplicated concurrent `scanSubnetForBluOS` calls across Onboarding and background polling, sharing progress updates and replaying the latest scan state.

## [1.1.0] - 2026-12-28

### Added
- **4-Model Gemini Fallback Chain & Per-Model Cooldowns:** Structured tiering with `gemini-helium`, LOW thinking config, per-model `429` cooldowns with `flash-lite` fallback, rich-model timeout fallback, and 7-day cache TTL when rich tasks fall back to `flash-lite`.
- **Richer Story Grounding:** Grounded track stories and Showcase whispers in album wikitext with optional Google Search grounding and scope-aware album story labels.
- **Adaptive Accent Highlights:** Applied adaptive album-art accent color to the Related view and interactive stage focus highlights.

### Fixed
- **"This Track" Credits Delta:** Added hybrid role filtering, Hebrew parsing/role normalization, and structural guards for accurate track-vs-album personnel separation.
- **Cross-Script LRCLIB Lyrics Lookup:** Improved alias matching across scripts with a 1-day negative cache TTL.
- **Paused View Continuity:** Preserved the active paused editorial view across track changes with a brief loading hold.

## [1.0.1] - 2026-12-09

### Fixed
- Fixed onboarding font glyphs, LG Developer Mode renewal status text, and preview controls.

## [1.0.0] - 2026-12-08

### Added
- **8 Dynamic Editorial Views:** Time-synced/plain Lyrics (LRCLIB), Credits & Personnel (MusicBrainz + Wikipedia with Album-Session Credits Delta), Grounded Music Stories/Anecdotes (Wikipedia + optional Google Gemini), Album Deep-Dive, Tracklist, Artist Profile, Liner Gallery, and Related Music Discovery.
- **Liner Notes Rabbit Hole (`Explore` Drawer):** Interactive 3-level artist, producer, and album exploration graph without interrupting active playback.
- **Signal Path Popover:** Live BluOS playback telemetry breakdown from the top-bar audio format badge.
- **OLED Protection & Visual Polish:** True `#000000` canvas, adaptive album-art accent palette, Showcase Ambient Wings & Whispers, coprime Lissajous pixel orbit (`887s` / `1031s`), `15m` layout mirroring, `5m` drifting clock screensaver, and LG TV keep-awake.
- **Opt-In ListenBrainz Scrobbling:** Honest accumulated playback timer, Repeat-1 detection, radio/HDMI passthrough filtering, and offline retry queue.
- **Bilingual English & Hebrew Support:** Bundled Heebo fonts (SIL OFL 1.1) and pure-script bilingual grounding.
- **First-Time BYOK Onboarding Wizard:** Cinema Centered setup flow with offline ISO/IEC 18004 QR code generation and `gemini-3.8-flash` default model.
- **Synced Lyrics Precision & OLED Smoothness:** Sub-second playback clock anchoring with LRC `[offset:]` support, live LAN player discovery progress with Settings guidance, and smooth view transitions without brightness flashes while OLED-dimmed.
- **Dual Build Targets & CI/CD:** Lean standalone LG webOS `.ipk` (`io.github.tuvalo.bluoscompanion`) separated from the shared-core Interactive Web Demo (`npm run build:demo`), plus GitHub Actions workflows for CI, tagged `.ipk` Releases, and GitHub Pages.
- **Automated Test Suite:** 132 zero-dependency Node.js tests covering contracts, resilience, scrobbling, Explore graph, LAN server hardening, and webOS ES5 syntax compatibility.
