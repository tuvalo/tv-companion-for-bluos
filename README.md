# TV Companion for BluOS

**A zero-dependency, true-black 4K OLED "Now Playing" companion for BluOS music streamers on Smart TVs (LG webOS, Google TV / Android TV, and Samsung Tizen)—combining synced lyrics, interactive liner notes, and grounded AI music stories.**

[![License: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/License-PolyForm%20Noncommercial%201.0.0-orange.svg)](./LICENSE)
[![CI](https://github.com/tuvalo/tv-companion-for-bluos/actions/workflows/ci.yml/badge.svg)](https://github.com/tuvalo/tv-companion-for-bluos/actions/workflows/ci.yml)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](#architecture--ai-pipeline)
[![LG webOS](https://img.shields.io/badge/platform-LG%20webOS%20TV-a50034.svg)](./docs/SETUP_WEBOS.md)
[![Samsung Tizen (Beta)](https://img.shields.io/badge/platform-Samsung%20Tizen%205.0%2B%20(Beta)-1428a0.svg)](./docs/SETUP_TIZEN.md)
[![Google TV (Beta)](https://img.shields.io/badge/platform-Google%20TV%2010%2B%20(Beta)-34a853.svg)](./docs/SETUP_GOOGLETV.md)
[![Interactive Demo](https://img.shields.io/badge/demo-Interactive%20Web%20Demo-38bdf8.svg)](https://tuvalo.github.io/tv-companion-for-bluos/)

> **[Try the Interactive Web Demo &rarr;](https://tuvalo.github.io/tv-companion-for-bluos/)**
> Runs 100% in your browser with simulated BluOS playback and fictional demo tracks—no amplifier, TV, or API keys required.

![TV Companion for BluOS running on a 65-inch LG OLED TV](./docs/media/hero-living-room.jpg)

---

## Why I Built This

Most hi-fi streamers show an album thumbnail and a progress bar on a TV—wasting a 65-inch OLED screen across the room while risking static burn-in. I wanted a **living-room liner-notes experience** engineered specifically for 10-foot viewing on an OLED panel: pure black, hardware burn-in protection, 24bit High resolution audio and AI music commentary that is grounded in real references instead of hallucinating trivia.

---

## Visual Tour

| Studio Stories & Anecdotes | Liner Notes Rabbit Hole (Explore Drawer) |
| :---: | :---: |
| ![Music Stories View](./docs/media/screenshot-stories.png) | ![Interactive Explore Drawer](./docs/media/screenshot-explore.png) |
| **Pure Showcase & Signal Path Telemetry** | **Split Editorial & Synced Lyrics** |
| ![Pure Showcase & Signal Path](./docs/media/screenshot-showcase.png) | ![Split Editorial Lyrics](./docs/media/screenshot-editorial.png) |

---

## Key Features

- **8 Dynamic Editorial Views + Smart Consolidation:**
  1. **Lyrics** — Time-synced `.lrc` playback via LRCLIB (centered `40px` bold active line) or clean top-aligned scroll for plain lyrics.
  2. **Credits & Personnel** — MusicBrainz + Wikipedia wikitext extraction with **Album-Session Credits Delta** (*Written By*, *This Track / Guests*, and *Core Album Lineup*).
  3. **Stories** — Recording, composition, and production anecdotes grounded in Wikipedia context with optional **Google Gemini** synthesis.
  4. **Album Deep-Dive** — Release overview, label/year metadata, and editorial notes.
  5. **Tracklist** — Active BluOS queue or album track sequence highlighting the currently playing track.
  6. **Artist Profile & Fanart** — Biography and imagery from TheAudioDB & Wikipedia.
  7. **Liner Gallery** — Curated artist, live performance, and release photography.
  8. **Related Music** — ListenBrainz similarity + LB Radio fallback with optional concise AI blurbs.
  - Automatically hides empty views, merges short Artist & Album blurbs (`< 400` chars) into **Artist & Album Overview**, and drops cleanly into **Pure Showcase Mode** for minimal tracks or HDMI eARC / optical passthrough inputs.
- **Liner Notes Rabbit Hole (`Explore` Drawer):** Click any credited songwriter, producer, musician, or recommended artist/track to open a 3-level interactive biography, discography, and collaborator graph without interrupting playback.
- **Signal Path Popover:** Click the top audio-format pill (`FLAC 24-bit/96kHz`, etc.) to inspect BluOS playback telemetry—source service, stream encoding, sample rate/bit depth, player model, and volume.
- **OLED Burn-In Protection:**
  - True `#000000` canvas with max `12%` opacity ambient cover backdrop and vibrant adaptive album-art accent palette enabled by default (toggleable in Settings).
  - **Coprime Lissajous pixel orbit** (`887 s` X / `1031 s` Y, `±6 px`) to prevent repetitive pixel trails.
  - **15-minute** split-screen layout mirroring and Showcase horizontal panning.
  - **5-minute** paused/stopped drifting digital-clock screensaver, plus TV keep-awake during active playback (LG webOS, Google TV, and Samsung Tizen).
- **Opt-In ListenBrainz Scrobbling:** Honest accumulated playback timer (ignores seeks, pauses, standby freezes, radio streams, and passthrough inputs), Repeat-1 detection, MusicBrainz ID attachment, and bounded offline retry queue.
- **Zero Dependencies & Multi-Platform Builds:** Shared core (`css/`, `js/`) produces lean standalone TV packages for LG webOS (`.ipk`), Google TV / Android TV (`.apk`), and Samsung Tizen (`.wgt`)—with no demo/mock code packaged—plus the GitHub Pages Interactive Demo.

---

## Architecture & AI Pipeline

```mermaid
flowchart LR
    BluOS["BluOS Player (:11000) / MockBluOS"] -->|"100s ETag Long-Poll + /Playlist"| Poller["BluOSController (js/bluos.js)"]
    Poller -->|"200ms Tick + Status"| App["AppController (js/app.js)"]
    App -->|"Queue & Track Continuity"| Session["AlbumSessionTracker (js/album-session.js)"]
    App -->|"Honest Playback Timer"| Scrobbler["ListenBrainz Scrobbler (js/scrobbler.js)"]
    App -->|"Concurrent Fetch + AbortController"| Meta["MetadataEngine (js/metadata*.js)"]
    Meta -->|"Check Versioned TTL Cache"| IDB["TTLIndexedDBCache (js/cache.js)"]
    Meta -->|"Deterministic First"| Sources["LRCLIB / Wikipedia / MusicBrainz / CAA / ListenBrainz / TADB"]
    Sources -->|"Grounded Context + Entity Validation"| Gemini["Google Gemini (Optional BYOK, 503 Chain + 429 Cooldown)"]
    Meta -->|"Progressive Section Updates"| UI["UIManager + Explore + Wings (js/ui*.js)"]
```

### AI Engineering Highlights

Rather than firing raw prompts at an LLM on every song change, the enrichment pipeline is built for living-room reliability—see **[`docs/AI_ENGINEERING.md`](./docs/AI_ENGINEERING.md)** and **[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)** for full details:

- **Deterministic-First + Grounded Generation:** MusicBrainz and Wikipedia REST/wikitext retrieval + music-entity validation run before Gemini is ever called, preventing homonym/disambiguation hallucinations.
- **Production LLM Guardrails:** `1.8 s` skip-settle debounce, `AbortController` cancellation on track skip, automatic `503` model fallback chain, RPM vs. RPD `429` cooldowns honoring `Retry-After`, safe JSON repair, and `90`-day versioned IndexedDB caching (`20` cache namespaces).
- **Session Memory & Observability:** Contiguous album-session topic deduplication plus an invisible, secret-redacted per-track pipeline logger ([`js/logger.js`](./js/logger.js)).
- **Strict Target Verification:** Zero runtime dependencies, ES5 syntax compliance across `js/` for older Smart TV Chromium engines (webOS & Tizen), and **178 automated unit/integration/contract tests** running in `~1.5 s`.

---

## Works Out of the Box vs. Optional BYOK

All settings and optional keys live exclusively in your TV browser's `localStorage` (`bluos_tv_settings_v1`)—there is no backend server or proxy.

| Capability | Zero Keys Required | Optional Key / Token (BYOK) |
| :--- | :---: | :--- |
| BluOS `/24` LAN discovery, playback & volume controls, Signal Path | Yes | — |
| Time-synced `.lrc` & plain lyrics (LRCLIB) | Yes | — |
| Artist/Album bios, Tracklists, Credits & Explore graph (Wikipedia, MusicBrainz, CAA, ListenBrainz, iTunes) | Yes | — |
| OLED protection suite, Adaptive Colors, Pure Showcase & Screensaver | Yes | — |
| Grounded Music Stories, Showcase Whispers & Related similarity blurbs | Wikipedia fallback | **Google Gemini API Key** (free tier supported; defaults to `gemini-helium`) |
| ListenBrainz scrobbling (`playing_now` + listens) | — | **ListenBrainz User Token** (free) |
| Extended Artist/Album fanart | Public tier (`123`, non-commercial) | **TheAudioDB Key** (optional, leave blank to skip) |
| Automatic 1,000-hour LG Developer Mode renewal *(LG webOS only)* | — | **LG 64-char `sessionToken`** |

---

## Quick Start

### 1. Try the Interactive Web Demo
Open **[tuvalo.github.io/tv-companion-for-bluos](https://tuvalo.github.io/tv-companion-for-bluos/)** in any modern browser, or preview it locally:

```bash
npm start
# Open http://localhost:8080/demo.html
```

### 2. Install on LG webOS TV (Recommended — `.ipk`)
Download the latest `io.github.tuvalo.bluoscompanion_<version>_all.ipk` from **[Releases](https://github.com/tuvalo/tv-companion-for-bluos/releases)** (or build it yourself with `npm run build:ipk`) and sideload via **webOS Dev Manager** or `@webos-tools/cli`.

See **[`docs/SETUP_WEBOS.md`](./docs/SETUP_WEBOS.md)** for full step-by-step instructions, including automatic 1,000-hour Developer Mode session renewal.

### 3. Install on Samsung TV (Tizen 5.0+ Beta — `.wgt`)
Supports **2019 and newer Samsung TVs (Tizen 5.0+ / Chromium 63+)**. Download the latest `io.github.tuvalo.bluoscompanion_<version>_tizen.wgt` from the latest **pre-release** on **[Releases](https://github.com/tuvalo/tv-companion-for-bluos/releases)** (or build it yourself with `npm run build:tizen`) and sideload via **[Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung)** ([apps2samsung.com](https://apps2samsung.com)), which handles DUID certificate signing automatically.

Sideloaded Samsung `.wgt` apps **never expire**. See **[`docs/SETUP_TIZEN.md`](./docs/SETUP_TIZEN.md)** for full step-by-step instructions, Samsung remote controls, and SmartThings tips.

### 4. Install on Google TV / Android TV 10+ (Beta — `.apk`)
Supports **Google TV & Android TV 10+** — Sony Bravia (2020+), Philips, TCL, Hisense, Nvidia Shield TV / Pro, Chromecast with Google TV, Google TV Streamer, and onn. 4K boxes. Download the latest `io.github.tuvalo.bluoscompanion_<version>_googletv.apk` from **[Releases](https://github.com/tuvalo/tv-companion-for-bluos/releases)** and install via **Downloader by AFTVnews** or `adb install`.

See **[`docs/SETUP_GOOGLETV.md`](./docs/SETUP_GOOGLETV.md)** for full step-by-step instructions, remote controls, and Google TV mobile keyboard tips.

### 5. Run Local LAN HTTP Server (No Sideloading)
> **Note:** Smart TV browsers (LG webOS, Samsung Tizen, and Chromium-based TV browsers) block `https://` websites from polling plain `http://<BLUOS_IP>:11000` devices on your LAN (Mixed Content / Private Network Access). Use one of the native TV packages above (`.ipk`, `.apk`, `.wgt`) or serve over local plain HTTP:

```bash
npm start
# Optional flags: PORT=8080 npm start | npm run start:debug | npm start --debug-log
```

Open the printed `http://<YOUR_LAN_IP>:8080/` URL in your TV's web browser and bookmark it. (`POST /api/debug-log` is disabled by default and requires `--debug-log` or `ENABLE_DEBUG_LOG=1`.)

---

## TV Remote & Keyboard Controls

| Input | Action |
| :--- | :--- |
| **Left / Right Arrow (`◀` / `▶`)** | Switch between editorial views (or exit Showcase; pauses auto-cycle for `60 s`) |
| **Up / Down Arrow (`▲` / `▼`) or Wheel** | Scroll long biographies, album reviews, credits, or unsynced lyrics |
| **`S` Key** | Toggle **Pure Showcase Mode** on/off |
| **`Back` / `Escape`** | Step back inside the **Explore** drawer or close overlays |
| **Play / Pause / Next / Previous** | Control BluOS playback (`/Pause?toggle=1`, `/Skip`, `/Back`) |
| **Pointer Click** | Select tabs, seek progress bar, open **Explore** nodes, inspect **Signal Path**, or open **Settings (`⚙️`)** |

> **D-Pad TVs (Google TV / Android TV & Samsung Tizen):** Full geometric D-pad spatial navigation across top-bar controls, playback/volume, live view tabs, and scrollable editorial content (`◀/▶/▲/▼`, `OK`, `Back`, and media keys), with a 15 s OLED-safe auto-fading focus ring. See [`docs/SETUP_GOOGLETV.md`](./docs/SETUP_GOOGLETV.md) and [`docs/SETUP_TIZEN.md`](./docs/SETUP_TIZEN.md) for the full D-pad map.

---

## Testing & Packaging

Requires Node.js `>= 18` with zero `npm install` needed:

```bash
npm test             # Run all unit, integration, contract & Smart TV (webOS/Tizen/Google TV) compatibility tests
npm run build:ipk    # Build dist/io.github.tuvalo.bluoscompanion_1.3.1_all.ipk
npm run build:demo   # Build static Interactive Demo site into dist/demo/
npm run build:tizen  # Stage dist/tizen/ and build dist/io.github.tuvalo.bluoscompanion_1.3.1_tizen.wgt
npm run build:android # Stage assets and build dist/io.github.tuvalo.bluoscompanion_1.3.1_googletv.apk
```

---

## Disclaimer & License

**TV Companion for BluOS** is an independent, unofficial source-available, non-commercial project. It is not affiliated with, endorsed by, or sponsored by Lenbrook Industries Limited (BluOS, Bluesound, NAD), LG Electronics Inc. (webOS), Google LLC (Google TV, Android TV, Gemini), Samsung Electronics Co., Ltd. (Tizen), MetaBrainz Foundation, or any other third-party service.

- Licensed under the **[PolyForm Noncommercial License 1.0.0](./LICENSE)** (source-available, non-commercial use only; commercial use or distribution requires written permission from the author).
- `Required Notice: Copyright (c) 2026 tuvalo (https://github.com/tuvalo/tv-companion-for-bluos)`
- Third-party font, icon, and runtime API attributions are listed in **[`THIRD_PARTY_LICENSES.md`](./THIRD_PARTY_LICENSES.md)**.
