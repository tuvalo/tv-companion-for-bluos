# TV Companion for BluOS — Architecture & Onboarding Guide

This document gives engineers a map of the codebase, module responsibilities, multi-platform TV and web demo builds, data contracts, and runtime constraints.

---

## 1. Runtime Constraints & Module Pattern

The app runs across **Smart TV platforms, a browser demo, and Node.js tests** without a build step, bundler, or transpiler:

1. **Native Smart TV Apps & Local LAN HTTP (LG webOS `.ipk`, Samsung Tizen `.wgt`, Google TV / Android TV `.apk`, or `npm start`):**
   - [index.html](../index.html) loads every JS file via classic `<script defer>` tags in strict dependency order (excluding demo/mock modules so production TV builds stay lean and hardware-focused).
   - Because webOS and Tizen Chromium engines block `<script type="module">` over `file://` due to CORS, each module uses an ES5-compatible IIFE (`(function (root) { 'use strict'; ... })(typeof window !== 'undefined' ? window : globalThis)`) that attaches its public API onto `window.BluOSTV`. Android TV serves the same staged assets on `http://localhost/` via `WebViewAssetLoader`.
   - Keep ES5 syntax across `js/` to maintain compatibility with older Smart TV Chromium engines (enforced by static lexer checks in [tests/build-and-hygiene.test.js](../tests/build-and-hygiene.test.js)).
2. **Interactive Web Demo (GitHub Pages via `npm run build:demo` or local `/demo.html`):**
   - [scripts/build-demo.js](../scripts/build-demo.js) transforms [index.html](../index.html) to inject `js/mock-bluos.js` and `js/demo-bootstrap.js`, sharing 100% of `css/` and core `js/`.
3. **Node.js Test Runner (`npm test`):**
   - Every module ends with `if (typeof module !== 'undefined' && module.exports) { module.exports = ...; }` so tests can `require('../js/<module>.js')` directly.

---

## 2. Script Load Order & Module Map

Files are loaded in [index.html](../index.html) in this dependency order:

| Layer | File(s) | `window.BluOSTV.*` | Responsibility |
| :--- | :--- | :--- | :--- |
| **Config & Platform** | `js/platform.js` | `Platform` | Runtime detection (`tizen` / `androidtv` / `webos` / `browser`), Chrome 63 polyfills (`Promise.allSettled`, `finally`), Tizen media key registration, native screensaver/exit/IP hooks (Tizen & Android TV), and LG Luna IP lookup. |
| | `js/config.js` | `Config` | `localStorage` settings persistence (`bluos_tv_settings_v1`), legacy setting migrations, and defaults. |
| | `js/logger.js` | `DebugLogger` | In-memory ring buffer for the *current* track's events, decisions, API calls, and errors; redacts secrets before `POST /api/debug-log`. |
| **Storage & Parsers** | `js/cache.js` | `Cache` | `TTLIndexedDBCache` with automatic in-memory fallback and key-cursor expiration/version pruning. |
| | `js/lrc-parser.js` | `LrcParser` | `.lrc` lyric parser (supports `[offset:]`, multi-timestamps, eLRC strip) and binary-search line matcher. |
| **BluOS Transport** | `js/mock-bluos.js` *(Demo & tests only)* | `MockBluOS` | In-memory BluOS HTTP simulator and fictional demo track/metadata payloads (excluded from production TV packages: `.ipk`, `.apk`, `.wgt`). |
| | `js/bluos.js` | `BluOS` | XML parsers (`DOMParser` + regex fallback for Node), `/24` LAN scanner, `100 s` ETag long-polling loop, `200 ms` local progress clock, and playback/volume commands. |
| **Metadata Engine** | `js/metadata-utils.js` | *(shared helpers)* | Track/artist normalization, edition/featured-artist stripping, cache-version registry (`CACHE_VERSIONS`), JSON repair, Wikipedia validators, `buildAvailableViews`. |
| | `js/metadata-clients.js` | *(base engine)* | `MetadataEngine` constructor, `_fetchJson` with AbortController + diagnostics, rate-limited MusicBrainz queue, Wikipedia REST/wikitext search, Gemini client. |
| | `js/metadata-credits.js` | *(credits)* | Wikipedia infobox/tracklist/personnel wikitext parsers, `fetchCredits`, `fetchAlbumCreditsBaseline`. |
| | `js/metadata-stories.js` | *(stories & whispers)* | `fetchAnecdotes` (track + album story batches), `fetchCollaboratorCrossovers`, `fetchShowcaseWhispers`. |
| | `js/metadata-explore.js` | *(rabbit hole graph)* | Lazy on-click `fetchExplorePerson` (Wikipedia + MusicBrainz discography/relations) and `fetchExploreAlbum` (release synopsis, tracklist, personnel). |
| | `js/metadata-catalog.js` | *(catalog views)* | `fetchCoverArt`, `fetchLyrics`, `fetchArtistProfile`, `fetchAlbumDeepDive`, `fetchRelatedMusic`, `fetchGallery`, `fetchTracklist`. |
| | `js/metadata.js` | `Metadata` | Top-level `MetadataEngine.prototype.fetchAll`, `validateApiKey`, and facade export (`BluOSTV.Metadata` / `module.exports`). |
| **Platform** | `js/webos-renewal.js` | `WebOSRenewal` | Periodic (`24 h`) call to LG's `ResetDevModeSession.dev` to keep sideloaded TV apps alive. |
| **UI Layer** | `js/ui-color.js` | *(palette helper)* | Canvas album-art sampling and OLED-safe adaptive accent palette calculation. |
| | `js/ui-wings.js` | *(showcase wings)* | Pure Showcase ambient flank placement geometry, collision eviction, and discrete fade transitions. |
| | `js/ui-settings.js` | *(settings modal)* | Settings `<dialog>` form binding, auto-save debouncing, LAN scan UI, existing-user onboarding banner, and live API-key verification status. |
| | `js/ui-onboarding.js` | `UIOnboarding` | First-run onboarding `<dialog>` wizard (Option C Hybrid), pure-ES5 offline ISO/IEC 18004 SVG QR encoder, and platform-specific phone keyboard instructions (LG ThinQ, Google TV / Home, Samsung SmartThings). |
| | `js/ui-explore.js` | *(explore drawer)* | Interactive Liner Notes Rabbit Hole drawer (`#view-explore`, breadcrumbs, Person & Album views). |
| | `js/ui.js` | `UI` | `UIManager` core DOM rendering, TV keep-awake (silent video on webOS, native hooks on Google TV & Tizen), Signal Path popover, and view renderers. |
| **Session & App** | `js/album-session.js` | `AlbumSession` | `AlbumSessionTracker` heuristics for contiguous album sessions, seen-story/whisper deduplication, and album-wide vs. per-track credits delta grouping. |
| | `js/scrobbler.js` | `Scrobbler` | Opt-in ListenBrainz scrobbler (`playing_now`, `single`, offline `import` queue) with honest accumulated playback timing, Repeat-1 detection, and radio/passthrough exclusions. |
| | `js/demo-bootstrap.js` *(Demo only)* | `DemoBootstrap` | Interactive web demo bootstrap: activates Demo Mode immediately and manages the dismissible tour banner. |
| | `js/dpad-nav.js` | `DpadNav` | Shared D-pad focus controller for Samsung Tizen & Google TV / Android TV (Lean-Back default, `OK` Focus Mode, spatial modal nav, Explicit Edit Mode for text inputs, and Exit Confirmation dialog; dormant on LG/browser). |
| | `js/app.js` | `App` | `AppController` orchestrator: wires BluOS polling, track changes, progressive metadata updates, auto-cycling, OLED protection, and TV remote keys (LG Magic Remote, Google TV / Android TV, Samsung Tizen). |

---

## 3. Core Runtime Data Flow

```text
BluOS Player (:11000) / MockBluOSServer
   │  /Status?timeout=100&etag=... (XML)
   ▼
BluOSController (js/bluos.js)
   ├─► onProgressTick (200 ms) ──► UIManager.updateProgress + active lyric highlight
   └─► onStatus ──► AppController._handleBluOSStatus (js/app.js)
                       │
                       ├── Same trackKey ──► Update playback progress & UI now-playing state
                       └── New trackKey  ──► AppController._onTrackChanged
                                               ├── Abort previous MetadataEngine fetches
                                               ├── AlbumSessionTracker.onTrackChanged (detect album continuity)
                                               ├── MetadataEngine.fetchAll (progressive onSection callbacks)
                                               │      ├── TTLIndexedDBCache (get/set per section)
                                               │      └── LRCLIB / Wikipedia / MusicBrainz / CAA / TADB / ListenBrainz / iTunes / Gemini
                                               └── UIManager.renderStageViews + adaptive color + Showcase Wings
```

---

## 4. Key Design Invariants

- **Progressive UI Updates:** `MetadataEngine.prototype.fetchAll` runs section fetchers concurrently (`Promise.allSettled`) and invokes `onSection(section, value)` as each settles, guarded by `trackFetchId` in `AppController` so stale responses from skipped tracks are ignored.
- **Pure Showcase & Non-Track Inputs:** HDMI eARC / Capture / Optical passthrough inputs (`isNonTrackInput`) skip all external metadata/AI lookups and lock the UI cleanly into minimal presentation.
- **OLED Burn-In Protection (`js/app.js`):**
  - Coprime Lissajous pixel orbit (`887 s` X / `1031 s` Y, `±6 px`) moves `#pixel-orbit-layer` smoothly without tracing a fixed circle.
  - Split-screen layout mirrors left/right every `15 min` (`oledMirrorIntervalMinutes`).
  - Pure Showcase pans horizontally (`[0, +1, 0, -1]`) every `15 min` and dims after `30 s` idle.
  - Paused/stopped playback activates a drifting digital-clock screensaver after `5 min`.
- **Cache Versioning (`CACHE_VERSIONS` in `js/metadata-utils.js`):** Whenever parsing or prompt logic changes for a section, bump its version number; `TTLIndexedDBCache.pruneExpired` removes obsolete keys on startup after first-track lookups settle.

---

## 5. Testing & Packaging

- **Unit & Integration Tests:** `npm test` runs `node --test tests/*.test.js` (zero external dependencies), including source contract tests (`tests/app.test.js`) and Smart TV (webOS/Tizen) ES5 compatibility + build hygiene checks (`tests/build-and-hygiene.test.js`).
- **LAN HTTP Server:** `npm start` runs `scripts/serve.js` on port `8080` (read-only by default, serves `/demo.html` and read-only `GET /api/network-info` for subnet discovery; pass `--debug-log` or `ENABLE_DEBUG_LOG=1` to enable `POST /api/debug-log` writing sanitized JSON reports to `logs/`).
- **Samsung Tizen Package:** `npm run build:tizen` stages `dist/tizen/` (injecting `$WEBAPIS/webapis/webapis.js` and `tizen/config.xml` with `required_version="5.0"`) and builds `dist/io.github.tuvalo.bluoscompanion_1.3.1_tizen.wgt` for sideloading via Apps2Samsung (or Tizen Studio CLI). `npm run build:tizen:demo` includes demo playback (`_tizen_demo.wgt`).
- **Google TV / Android TV Package (Beta):** `npm run build:android` stages lean production assets into `android/app/src/main/assets/` (rewriting viewport to `width=1920, user-scalable=no` for `xhdpi` TV WebViews) and invokes `./gradlew assembleRelease` to build `dist/io.github.tuvalo.bluoscompanion_<version>_googletv.apk` (`minSdk = 29`, `targetSdk = 35`, `compileSdk = 36`, hosted via `WebViewAssetLoader` on `http://localhost/`).
- **webOS Package:** `npm run build:ipk` builds `dist/io.github.tuvalo.bluoscompanion_1.3.1_all.ipk` (excluding `js/mock-bluos.js` and `js/demo-bootstrap.js`) using `ares-package` if available, or a built-in pure-Node `ar` + `tar.gz` packager.
- **Interactive Demo Bundle:** `npm run build:demo` outputs a standalone GitHub Pages bundle into `dist/demo/`.
