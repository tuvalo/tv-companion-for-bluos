# AI Engineering & Grounded Pipeline Design

This document details how **TV Companion for BluOS** integrates LLM capabilities (**Google Gemini**) in a 10-foot living-room music interface where **hallucinations are jarring**, **API quotas are finite**, and **listeners skip tracks mid-request**—without any backend server or external npm dependencies.

---

## 1. Design Philosophy: Deterministic-First, Grounded, Fail-Quiet

Most LLM-powered side projects pass a prompt directly to an API and render whatever comes back. On a 65-inch TV screen while listening to music, that breaks down quickly:

1. **Unconstrained generation hallucinates studio trivia** (inventing fake producers, wrong years, or mixing up homonymous songs/bands).
2. **Every track skip triggers wasted API calls** unless requests are debounced and abortable.
3. **Rate limits (`429`) and transient capacity errors (`503`)** degrade the whole listening session if each subsystem retries blindly.

Instead, this codebase follows three strict rules:

- **Retrieve & validate before generating:** Fetch deterministic context from Wikipedia, Wikimedia, MusicBrainz, Cover Art Archive, ListenBrainz, and LRCLIB first.
- **LLM as targeted synthesizer/fallback, not primary database:** Use structured parsers first; invoke Gemini only where unstructured prose needs synthesis (track/album stories, Showcase whispers, short similarity blurbs, or unstructured Wikipedia personnel extraction).
- **Fail quiet:** If Gemini is unconfigured, throttled, or returns low-confidence/malformed output, the view gracefully falls back to deterministic data or hides cleanly—never showing broken UI or error popups.

---

## 2. Grounded Anti-Hallucination Pipeline

### Retrieval & Entity Validation (`js/metadata-utils.js`, `js/metadata-stories.js`)

Before generating track or album anecdotes, `MetadataEngine` gathers verifiable context from Wikipedia (REST summaries + full article wikitext) and MusicBrainz:

- **Disambiguation & Off-Topic Rejection:** Helpers (`isMusicRelatedWikipediaSummary`, `isValidArtistWikipediaSummary`, `isValidTrackWikipediaSummary`, `isValidAlbumWikipediaSummary`) inspect Wikipedia summaries and reject non-music homonyms (e.g., films, rivers, towns, or generic disambiguation pages) before they ever reach a prompt or fallback card.
- **Parent-Album Wikitext Track Mining (`extractTrackContextFromAlbumWikitext`):** When a song lacks its own Wikipedia article, `MetadataEngine` fetches (or reuses from session memory) the parent album's Wikipedia wikitext, extracts infobox facts (`Producer`, `Released`, `Studio`, `Recorded`, `Label`), and pulls only prose paragraphs mentioning the track (skipping tracklists/tables and guarding title-track/short-title false positives).
- **Anchored Grounding & Anti-Guessing Guardrails:** Track story and whisper prompts default to `0 to 3` items whenever track-specific Wikipedia context is absent, and explicitly forbid guessing a song's namesake/subject from its title word alone or contradicting verified album/track credits.
- **Optional Google Search Grounding Fallback (`enableGeminiSearchGrounding`):** When a track has no standalone Wikipedia article or parent-album track mention (Stories and Track Whispers), or when an album/release has no TheAudioDB description or Wikipedia article (Album Deep-Dive), requests attach Gemini's `google_search` tool (`tools: [{ google_search: {} }]`), retrying once without `tools` on `400`/`403`, dropping ungrounded items if search ran with `0` `groundingChunks`, and rejecting AI refusal/meta-error text via `isAiRefusalOrErrorText` so unavailable views omit cleanly instead of displaying error prose.
- **Bilingual Pure-Script Guards (`sanitizeStoryTextLanguage`):** Supports English and Hebrew playback seamlessly—grounding Hebrew tracks against Hebrew Wikipedia (`he.wikipedia.org`) and stripping unintended mixed-script artifacts so Hebrew stories stay pure Hebrew and English stories stay pure English.
- **Safe JSON Repair (`parseJsonSafely`):** Tolerates markdown code fences and minor trailing formatting quirks from LLM JSON responses, returning `null` safely rather than throwing UI exceptions.

### Hybrid Deterministic-First + LLM Fallback (`js/metadata-credits.js`, `js/metadata-explore.js`)

- **Credits & Personnel:** Queries MusicBrainz recording and release relationships first, then runs deterministic Wikipedia infobox/tracklist/personnel wikitext parsers, and invokes Gemini **only** when structured wikitext parsing cannot cleanly extract personnel from prose.
- **Explore Graph (`fetchExplorePerson`):** Resolves biography/portrait quickly from Wikipedia + MusicBrainz/ListenBrainz Popularity/iTunes; when a producer/engineer lacks clean MusicBrainz release-groups, deterministic Wikipedia discography parsing runs first with a grounded Gemini fallback over the artist's *Career* section.

---

## 3. Production LLM Resilience (`js/metadata-clients.js`, `js/metadata-utils.js`)

| Guardrail | Implementation | Purpose |
| :--- | :--- | :--- |
| **Skip-Settle Debounce** | `DEFAULT_GEMINI_SETTLE_DELAY_MS = 1800` ms | Avoids firing Gemini calls when a listener skips rapidly through a playlist. |
| **In-Flight Cancellation** | `AbortController` wired per `trackFetchId` in `AppController` | Cancels stale fetches immediately on track change and ignores late callbacks. |
| **429 & 503 Model Fallback Chain** | `getGemini503FallbackChain` (`gemini-helium` → `gemini-3.8-flash` → `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite`) | Automatically degrades down the chain when a model hits `429` rate limits, `503` capacity errors, or a per-request timeout on rich models (`gemini-helium` / `gemini-3.8-flash`). |
| **Per-Model RPM vs. RPD 429 Cooldown** | Per-model cooldown tracker (`25s` RPM / `15m` RPD, honoring `Retry-After`) | Routes straight to the next non-cooled model when an earlier model is cooling down, failing fast only when all chain models are in cooldown; resets on API key change. |
| **Low Thinking Level** | `getGeminiThinkingConfig` (`thinkingConfig: { thinkingLevel: 'LOW' }` across all Gemini requests) | Caps internal reasoning overhead on every model (`gemini-helium`, `3.8-flash`, and `flash-lite`) to lower TV latency and output/thinking token cost. |
| **Tiered Model Routing** | `resolveGeminiModelForTier` (`tier: 'rich'` & `tier: 'structured'`) | Routes structured extraction/summarization tasks (album summary, collaborator crossovers, Wikipedia credits fallback, producer discography, ListenBrainz-backed Related blurbs) directly to `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite`, while `tier: 'rich'` ensures Stories and Showcase Whispers always start on `gemini-helium` (or user-selected `gemini-3.8-flash`) and fall back down the standard chain even when a `flash-lite` model is configured. |
| **Per-Request Timeout** | `DEFAULT_GEMINI_TIMEOUT_MS = 20000` ms | Prevents hung TV browser fetches from stalling progressive stage updates; rich models (`gemini-helium` / `gemini-3.8-flash`) fall back down the chain on timeout while `flash-lite` exits quietly. |
| **Versioned IndexedDB Cache** | 21 section keys in `CACHE_VERSIONS` (`album: 5`, `anecdotesAi: 9`, `anecdotesAlbum: 3`, `whispersTrack: 4`, `whispersAlbum: 2`; `90d` anecdotes/whispers, `30d` standard, `7d` unsynced lyrics & `flash-lite` fallbacks) | Eliminates repeat LLM calls across plays; rich tasks that fall back to `flash-lite` cache for only `7d` (full `90d`/`30d` reserved for `gemini-helium` and `gemini-3.8-flash`), and bumping a version prunes obsolete entries on startup. |

---

## 4. Session-Aware Memory & Credits Delta (`js/album-session.js`)

Listening to a full album is different from listening to shuffle radio:

- **Contiguous Album-Session Detection (`AlbumSessionTracker`):**
  - **Tier A (`applyPlaylistQueue`):** Detects `>= 3` consecutive distinct tracks from the same album in the BluOS `/Playlist` queue.
  - **Tier B (`onTrackChanged`):** Confirms continuity via meaningful playback (`>= 45s` or `>= 40%` track duration) or adjacent release track numbers.
- **Cross-Track Story & Whisper Deduplication:** Tracks seen story topics, collaborator crossovers, and Showcase whispers across the album session so consecutive tracks never repeat the same anecdote.
- **Credits Delta Grouping (`computeCreditsDelta`):** Compares each track's credits against an album-wide baseline to separate *Written By* and *Track-Specific / Guest* personnel from the *Core Album Lineup*.

---

## 5. Observability & Secret-Redacted Diagnostics (`js/logger.js`)

Evaluating prompt changes and entity-matching heuristics on a TV requires visibility without leaking user secrets:

- `TrackDebugLogger` maintains an invisible in-memory ring buffer scoped strictly to the **current track session**, capturing every retrieval source, cache hit/miss, filter/confidence decision, API timing, and error.
- Before exporting diagnostics (`Send Debug Log` in Settings) or logging API key verification failures, all query parameters (`?key=...`), `Authorization` headers, and LG Dev Mode tokens are automatically redacted.
- On the local LAN dev server ([`scripts/serve.js`](../scripts/serve.js)), `POST /api/debug-log` is **disabled by default** and must be explicitly enabled via `--debug-log` or `ENABLE_DEBUG_LOG=1`.

---

## 6. How This Was Built: AI-Assisted Engineering Craft

This project was developed in close collaboration with AI coding agents—using strict engineering constraints rather than "vibe coding":

- **Strict Target Guardrails:** No bundler or transpiler, zero runtime npm dependencies, and ES5 compatibility across `js/` so the app runs cleanly across Smart TV WebViews—including older LG webOS and Samsung Tizen Chromium engines over `file://`—enforced automatically by static AST/lexer checks in [`tests/build-and-hygiene.test.js`](../tests/build-and-hygiene.test.js).
- **Modular Boundaries:** Metadata retrieval, credits parsing, AI storytelling, Explore graph traversal, album-session state, scrobbling, and UI sub-controllers live in single-responsibility modules mapped in [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md).
- **Context Hygiene (`.antigravityignore`):** Committed [`/.antigravityignore`](../.antigravityignore) intentionally excludes multi-megabyte debug JSON snapshots (`logs/`), packaged TV/demo build outputs (`dist/`), font binaries, and PNG assets so AI coding agents spend context budget on source modules and contracts rather than noisy binary/log artifacts.
- **178 Automated Tests:** Contract, resilience, scrobbler, Explore graph, server security, and Smart TV compatibility tests run via `npm test` in ~1.5 seconds with zero external dependencies.
