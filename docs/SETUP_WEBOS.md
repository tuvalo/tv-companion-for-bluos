# LG webOS TV Setup & Sideloading Guide

This guide walks through installing **TV Companion for BluOS** onto an LG webOS OLED/LCD TV as a standalone native-launched web app (`.ipk`), or running it from your local network.

> **Why not host the real TV app on `https://`?**
> LG webOS Chromium enforces **Mixed Content** and **Private Network Access (PNA)** rules that block `https://` pages from polling your local `http://<BLUOS_IP>:11000` amplifier/streamer. Use either the standalone `.ipk` (recommended) or the local plain-HTTP LAN server.

---

## Prerequisites

- **LG TV running webOS** (OLED or LCD) connected to your home network.
- **BluOS-enabled player/amplifier** (e.g., Bluesound NODE/POWERNODE, NAD, PSB, DALI) on the same LAN subnet.
- **A computer** on the same network for initial sideloading (not needed once the `.ipk` is installed).

---

## Step 1: Enable Developer Mode on Your LG TV

1. Open the **LG Content Store / Apps** on your TV and install the official **Developer Mode** app.
2. Create or sign in with a free LG Developer account (<https://webostv.developer.lge.com/>).
3. Launch the **Developer Mode** app on the TV:
   - Toggle **Dev Mode Status** to **ON** (the TV will reboot).
   - Re-open **Developer Mode** and toggle **Key Server** to **ON**.
   - Note the **Passphrase** and the **IP Address** shown on screen, as well as the **Remaining Time** counter.

---

## Step 2: Get the `.ipk` Package

### Option A — Download Prebuilt `.ipk` (Fastest)

1. Go to the [GitHub Releases](https://github.com/tuvalo/tv-companion-for-bluos/releases) page.
2. Download `io.github.tuvalo.bluoscompanion_<version>_all.ipk` (and optionally verify it against `SHA256SUMS.txt`).

### Option B — Build Locally from Source

Requires Node.js `>= 18` (zero npm installs required):

```bash
git clone https://github.com/tuvalo/tv-companion-for-bluos.git
cd tv-companion-for-bluos
npm run build:ipk
```

This outputs `dist/io.github.tuvalo.bluoscompanion_<version>_all.ipk` (uses `ares-package` if `@webos-tools/cli` is installed, or the built-in pure-Node `.ipk` packager).

---

## Step 3: Sideload onto Your TV

### Option A — GUI: webOS Dev Manager (Easiest)

1. Download **webOS Dev Manager** (<https://github.com/webosbrew/dev-manager-desktop>).
2. Click **Add Device**, enter your TV's IP address, and enter the **Key Server Passphrase** from Step 1.
3. Click **Install**, select `io.github.tuvalo.bluoscompanion_<version>_all.ipk`, and launch **TV Companion for BluOS** from the TV home bar.

### Option B — CLI: `@webos-tools/cli`

```bash
npm install -g @webos-tools/cli
ares-setup-device                          # Add your TV (e.g. name: mytv)
ares-novacom --device mytv --getkey        # Enter the TV's 6-char Key Server passphrase
ares-install --device mytv ./dist/io.github.tuvalo.bluoscompanion_<version>_all.ipk
```

---

## Step 4: Configure Player & Optional Keys on the TV

On first launch, open **Settings (`⚙️`)** in the top-right corner.

> **Tip:** Typing IP addresses or API keys with the LG Magic Remote on-screen keyboard is slow—use the **LG ThinQ mobile app** keyboard on your phone to paste directly into the TV input fields!

1. **BluOS Player:** Click **Scan LAN (/24)** to automatically find your BluOS device on your subnet, or enter its static IP (`Port: 11000`). Enable **Auto-subnet scan on startup** if your router uses dynamic DHCP leases.
2. **Optional Keys (All Stored Locally in TV `localStorage`):**
   - **Google Gemini API Key:** Unlocks grounded recording anecdotes, Showcase Ambient Whispers, and Related Music blurbs.
   - **ListenBrainz User Token:** Enables opt-in ListenBrainz scrobbling (`playing_now` + honest accumulated listens, skipping radio & HDMI passthrough).
   - **TheAudioDB Key:** Optional (`123` uses the public non-commercial tier, or leave blank to skip).

---

## Step 5: Automatic 1,000-Hour Developer Mode Renewal

LG Developer Mode sessions expire after 1,000 hours unless renewed (which causes sideloaded apps to disappear until re-enabled). This app handles renewal automatically:

1. Obtain your **64-character `sessionToken`**:
   - If you use **webOS Dev Manager**, open the **Info / Developer Mode** panel and copy the **Session Token** (or inspect the renewal URL shown by LG's developer portal).
   - Or check `~/.webos/ose/` / `ares-novacom` device config depending on your OS/tooling.
2. Paste the 64-character token into **Settings (`⚙️`) → 5. System & LG webOS Renewal → LG Dev Mode 64-char Session Token**.
3. Click **Renew Session Now** to test immediately. From then on, `js/webos-renewal.js` automatically pings LG's official `ResetDevModeSession.dev` endpoint on startup and every `24 hours`.

---

## Alternative: Local LAN HTTP Server (No Sideloading Needed)

If you prefer not to enable Developer Mode, run the built-in zero-dependency HTTP server on an always-on machine (e.g., Raspberry Pi, Mac Mini, NAS):

```bash
npm start
# Optional: PORT=8080 npm start
```

Open the printed `http://<YOUR_LAN_IP>:8080/` URL in the LG webOS TV browser and bookmark it.

---

## Troubleshooting

- **BluOS player not found during LAN scan:** Ensure your TV and BluOS player are on the same `/24` subnet and not isolated by a Guest Wi-Fi / AP-isolation rule. If your player is on another subnet, enter its IP directly.
- **API keys fail verification:** Open Settings (`⚙️`) and check the **API Key Verification Diagnostics** panel that appears beneath any invalid key—it shows exact HTTP status codes and redacted request/response headers.
- **Filing a bug report with pipeline diagnostics:** Start the local server with opt-in logging (`npm run start:debug`, `npm start --debug-log`, or `ENABLE_DEBUG_LOG=1 npm start`), reproduce the track issue, click **Send Debug Log** in Settings, and attach the sanitized report from `logs/latest.json` (always verify no personal details remain before uploading).
