# Security Policy

## Security Model & Privacy Architecture

- **100% Client-Side Storage:** User-configured BluOS player IPs, optional API keys (Google Gemini, ListenBrainz, TheAudioDB), and LG Developer Mode session tokens (LG webOS only) are stored exclusively in the TV app/browser's `localStorage` (`bluos_tv_settings_v1`). This repository contains no backend server, telemetry, analytics, or hardcoded credentials.
- **LAN-Only Player Communication:** BluOS status polling and transport/volume commands communicate directly with your local BluOS player over your LAN (`http://<BLUOS_IP>:11000`).
- **Read-Only Default Dev Server:** `scripts/serve.js` serves only allowlisted static directories/files (`index.html`, `appinfo.json`, `icon.png`, `largeIcon.png`, `css/`, `js/`) with path-traversal checks. The `POST /api/debug-log` endpoint is **disabled by default** (`404`) and must be explicitly enabled via `--debug-log` or `ENABLE_DEBUG_LOG=1`.
- **Automatic Secret Redaction:** `DebugLogger` (`js/logger.js`) and API key verification diagnostics strip API keys, `Authorization` headers, and LG session tokens before logging or writing debug snapshots.

## Supported Versions

Only the latest release on `main` receives security updates.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through **GitHub Security Advisories** (`Security` tab &rarr; `Report a vulnerability` on this repository). Please include:

- A description of the vulnerability and affected file(s) or endpoint(s)
- Steps to reproduce or a minimal proof of concept
- Potential impact (e.g., XSS via external metadata, path traversal in `scripts/serve.js`, secret leakage in logs)
