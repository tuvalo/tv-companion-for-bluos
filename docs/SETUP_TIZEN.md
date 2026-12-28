# Samsung Tizen TV Setup & Sideloading Guide

This guide walks through installing **TV Companion for BluOS** onto a **Samsung Smart TV (Tizen 5.0+ / 2019 and newer)** using the one-command Docker installer.

> **Compatibility floor:** **Tizen 5.0 (2019 models, Chromium 63+)** through **Tizen 9.0+ (2025/2026 models)**. Older 2017–2018 TVs (Tizen 3.0–4.0) are not supported.
>
> **Good news:** Unlike LG Developer Mode (which expires every 1,000 hours), sideloaded Samsung `.wgt` apps **never expire**.

---

## Prerequisites

- **Samsung Smart TV running Tizen 5.0+** (2019 or newer, e.g., Q60R, Q80T, QN90B, S90C, S95D, etc.).
- **BluOS-enabled player/amplifier** (e.g., Bluesound NODE/POWERNODE, NAD, PSB, DALI) on the same LAN subnet.
- **A computer with Docker Desktop** (Windows, macOS including Apple Silicon, or Linux) for initial sideloading—not needed once installed.

---

## Step 1: Enable Developer Mode on Your Samsung TV

1. Open **Apps** on your Samsung TV.
2. Using the remote control, type **`12345`** (on a Smart Remote without number buttons, press the `123` button to bring up the on-screen number pad).
3. In the **Developer Mode** popup:
   - Switch **Developer Mode** to **ON**.
   - Enter the **local IP address of the computer** running Docker (e.g., `192.168.50.10`).
4. Click **OK**, then **hard reboot the TV** by holding the remote's Power button until the Samsung logo appears (or unplugging for 10 seconds).

---

## Step 2: Install via Docker One-Liner

### Tizen 5.0–7.0 (2019–2023 TVs, including Q60R)

Run this single command, replacing `<TV_IP>` with your Samsung TV's local IP address:

```bash
docker run --rm ghcr.io/tuvalo/tv-companion-for-bluos-tizen <TV_IP>
```

The container connects via `sdb`, generates a local signing certificate, packages `.wgt`, and installs **TV Companion for BluOS** directly onto your TV's Apps bar.

### Tizen 8.0+ (2024+ / One UI TVs)

Newer Samsung TVs enforce a stricter certificate chain bound to your TV's **DUID** (Device Unique ID). Generate a free Samsung Author + Distributor `.p12` certificate pair once using Tizen Studio Certificate Manager (targeting your TV's DUID), place `author.p12` and `distributor.p12` inside a `tizen-certs/` folder, and run:

```bash
docker run --rm \
  -v "$(pwd)/tizen-certs:/certificates" \
  ghcr.io/tuvalo/tv-companion-for-bluos-tizen <TV_IP> <CERT_PASSWORD>
```

> **Apple Silicon Mac note:** The installer image is `linux/amd64` and runs transparently via Docker Desktop's Rosetta x86_64 emulation.

> **Using the pre-release `:edge` image:** Before a formal `v*` release tag is published, append `:edge` to the image name (`ghcr.io/tuvalo/tv-companion-for-bluos-tizen:edge`).

---

## Step 3: Remote Controls & Setup on Samsung TV

The app uses **Option B D-pad navigation** built specifically for Samsung remotes (no air-mouse pointer required):

| State | Button | Action |
| :--- | :--- | :--- |
| **Lean-Back Mode (default)** | `◀ / ▶` | Switch editorial views (clean screen, no focus ring) |
| | `▲ / ▼` | Scroll long lyrics, stories, credits, or bios |
| | `OK / Enter` | Enter **Focus Mode** to select buttons/tabs/Explore links |
| | `Back (Return)` | Close overlay / pop Explore / exit Showcase / **Exit app prompt** |
| **Focus Mode** | `▲ ▼ ◀ ▶` | Move focus ring across controls (auto-clears after 15 s idle) |
| | `OK / Enter` | Activate focused button, tab, or track |
| | `Back (Return)` | Return to Lean-Back Mode |
| **Anywhere** | Media Keys | Play/Pause, Next, Previous on BluOS player |

> **Tip:** Typing IP addresses or API keys with the TV on-screen keyboard is slow—use the **Samsung SmartThings** mobile app keyboard on your phone (QR codes are shown right inside the onboarding wizard).

---

## Step 4: Remote Troubleshooting & Diagnostics

If something behaves unexpectedly on a remote Samsung TV, open **Settings (`⚙️`) → 5. System & Maintenance** and snap a photo of the bottom monospace **Diagnostics** line. It displays:
- Detected platform (`tizen`) and Chromium version
- TV local IP (`webapis.network.getIp()`)
- Active Chrome 63 compatibility fallbacks (`XHR fallback`, `flex-gap fallback`)
- Last BluOS connection error or uncaught JS error (if any)

---

## Step 5: Testing Without a Physical TV (Samsung Remote Test Lab)

Samsung offers free cloud access to real physical 2021–2025 TVs via [Samsung Remote Test Lab](https://developer.samsung.com/remote-test-lab). Because cloud TVs cannot reach your home LAN BluOS player, mint a signed **demo** `.wgt` (includes simulated BluOS playback while keeping full Tizen Focus Mode & Exit Confirmation):

```bash
docker run --rm \
  -v "$(pwd)/out:/out" \
  ghcr.io/tuvalo/tv-companion-for-bluos-tizen --package-only --with-demo
```

Upload `out/TVCompanionForBluOS_demo.wgt` to your Remote Test Lab TV session and test with the virtual Samsung remote. *(Remember to uninstall your `.wgt` before ending a shared RTL session.)*

---

## Alternative: Local Manual Staging Build

To stage the Tizen app directory and unsigned `.wgt` locally without Docker (Node.js `>= 18`, zero npm installs):

```bash
npm run build:tizen        # Outputs dist/tizen/ and dist/BluOSCompanion_<ver>_unsigned.wgt
npm run build:tizen:demo   # Outputs dist/tizen-demo/ and demo unsigned .wgt
```
