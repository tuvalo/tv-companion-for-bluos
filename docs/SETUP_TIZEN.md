# Samsung Tizen TV Setup & Sideloading Guide

This guide walks through installing **TV Companion for BluOS** onto a **Samsung Smart TV (Tizen 5.0+ / 2019 and newer)** using the open-source **[Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung)** installer ([apps2samsung.com](https://apps2samsung.com))—the easiest mirror to LG's webOS Dev Manager workflow.

> **Compatibility floor:** **Tizen 5.0 (2019 models, Chromium 63+)** through **Tizen 9.0+ (2025/2026 models)**. Older 2017–2018 TVs (Tizen 3.0–4.0) are not supported.
>
> **Good news:** Unlike LG Developer Mode (which expires every 1,000 hours), sideloaded Samsung `.wgt` apps **never expire**.

---

## Prerequisites

- **Samsung Smart TV running Tizen 5.0+** (2019 or newer, e.g., Q60R, Q80T, QN90B, S90C, S95D, etc.).
- **BluOS-enabled player/amplifier** (e.g., Bluesound NODE/POWERNODE, NAD, PSB, DALI) on the same LAN subnet.
- **A phone or computer** (Windows, macOS, Linux, Android, or iOS) on the same Wi-Fi/LAN for initial sideloading—not needed once installed.

---

## Step 1: Enable Developer Mode on Your Samsung TV

1. Open **Apps** on your Samsung TV.
2. Using the remote control, type **`12345`** *(if your remote doesn't have number buttons, press the `123` button first to open the on-screen number pad)*.
3. In the **Developer Mode** popup:
   - Switch **Developer Mode** to **ON**.
   - Enter the **local IP address** of the computer or phone running Apps2Samsung.
4. Click **OK**, then **hard reboot the TV** by holding the remote's Power button until the Samsung logo appears (or unplugging for 10 seconds).
5. Note your **TV's IP address** under **Settings → General → Network → Network Status**.

---

## Step 2: Get the `.wgt` Package

### Option A — Download Prebuilt `.wgt` (Fastest)

1. Go to the [GitHub Releases](https://github.com/tuvalo/tv-companion-for-bluos/releases) page.
2. Download `io.github.tuvalo.bluoscompanion_<version>_tizen.wgt` (and optionally verify it against `SHA256SUMS.txt`).

### Option B — Build Locally from Source

Requires Node.js `>= 18` (zero npm installs required):

```bash
git clone https://github.com/tuvalo/tv-companion-for-bluos.git
cd tv-companion-for-bluos
npm run build:tizen
```

This outputs `dist/io.github.tuvalo.bluoscompanion_1.1.0_tizen.wgt` (plus staged directory `dist/tizen/`).

---

## Step 3: Sideload with Apps2Samsung (Recommended)

1. Download and open **[Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung/releases)** ([apps2samsung.com](https://apps2samsung.com)) on Windows, macOS, Linux, Android, or iOS.
2. Connect to your Samsung TV by entering its IP address (or selecting it from Apps2Samsung's LAN scan).
3. Choose **Install a file / Custom WGT** and select `io.github.tuvalo.bluoscompanion_<version>_tizen.wgt`.
4. Apps2Samsung automatically handles TV **DUID** detection, **Samsung certificate signing** (working on both Tizen 5.0–7.0 and Tizen 8.0+/9.0+ One UI TVs), re-signing the `.wgt`, and installing it straight to your TV's Apps bar.
5. Launch **TV Companion for BluOS** from your Samsung TV Apps bar.

> **Alternative for developers:** You can also sign and install `dist/tizen/` manually with the official **Tizen Studio CLI** (`tizen package -t wgt -s <profile>` and `tizen install -n <wgt> -t <device_id>`).

---

## Step 4: Remote Controls & Setup on Samsung TV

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

## Step 5: Remote Troubleshooting & Diagnostics

If something behaves unexpectedly on a remote Samsung TV, open **Settings (`⚙️`) → 5. System & Maintenance** and snap a photo of the bottom monospace **Diagnostics** line. It displays:
- Detected platform (`tizen`) and Chromium version
- TV local IP (`webapis.network.getIp()`)
- Active Chrome 63 compatibility fallbacks (`XHR fallback`, `flex-gap fallback`)
- Last BluOS connection error or uncaught JS error (if any)
