# Contributing to TV Companion for BluOS

Thank you for your interest in contributing! This project intentionally keeps **zero runtime and test dependencies** so anyone with Node.js `>= 18` can clone, test, and package it immediately.

## Local Development Workflow

```bash
# Run the full test suite (178 tests)
npm test

# Start the local LAN server (TV app at /, Interactive Demo at /demo.html)
npm start

# Optional: enable POST /api/debug-log writing sanitized snapshots to logs/
npm run start:debug

# Build the standalone LG webOS .ipk package
npm run build:ipk

# Build the Samsung Tizen .wgt package
npm run build:tizen

# Stage Android TV assets (use `npm run build:android` for the full .apk)
npm run stage:android

# Build the static Interactive Demo bundle (dist/demo/)
npm run build:demo
```

## Engineering Rules & Constraints

1. **Zero external dependencies:** Do not introduce npm runtime or dev packages unless strictly justified.
2. **Smart TV ES5 compatibility across `js/` (LG webOS & Samsung Tizen):**
   - Every browser file under `js/` must use ES5-compatible IIFEs (`var`, `function`, `.prototype`) and export onto both `window.BluOSTV` and `module.exports`.
   - Do **not** use `const`, `let`, arrow functions (`=>`), template literals, ES6 `class`, optional chaining (`?.`), nullish coalescing (`??`), or ESM `import`/`export` in `js/`. This is enforced automatically by `tests/build-and-hygiene.test.js`.
3. **Keep production TV packages vs. Demo clean:**
   - `js/mock-bluos.js` and `js/demo-bootstrap.js` must remain excluded from `index.html` and all production TV builds (`scripts/build-ipk.js`, `scripts/build-tizen.js`, `scripts/build-android.js`).
   - Do not add copyrighted song lyrics, real personal IP addresses, or API keys to demo fixtures or tests.
4. **Cache versioning:** If you change fetching, parsing, or prompt output for a cached metadata section, bump its version number in `CACHE_VERSIONS` inside `js/metadata-utils.js`.
5. **Docs & Tests:** Add or update unit/contract tests in `tests/` for every behavioral change and update `docs/ARCHITECTURE.md` if adding or splitting modules.

## Pull Request Checklist

- [ ] `npm test` passes completely with 0 failures
- [ ] `npm run build:ipk`, `npm run build:tizen`, `npm run stage:android`, and `npm run build:demo` succeed cleanly
- [ ] New UI changes work cleanly on a dark `#000000` OLED canvas at 1080p/4K (10-foot readability)
- [ ] No API keys, tokens, or personal LAN IPs included in code, logs, or test fixtures
