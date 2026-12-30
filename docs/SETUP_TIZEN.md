# Samsung Tizen TV Setup & Sideloading Guide (Beta)

This guide walks through installing **TV Companion for BluOS** onto a **Samsung Smart TV (Tizen 5.0+ / 2019 and newer)** using the open-source **[Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung)** installer ([apps2samsung.com](https://apps2samsung.com)).

> **Compatibility:** **Tizen 5.0 (2019 models)** and newer. Older 2017–2018 TVs (Tizen 3.0–4.0) are not supported.
>
> Sideloaded Samsung `.wgt` apps **do not expire** once installed.

---

## Prerequisites

- **Samsung Smart TV running Tizen 5.0+** (2019 or newer).
- **BluOS-enabled player/amplifier** (e.g., Bluesound NODE/POWERNODE, NAD, PSB, DALI) on the same local network.
- **A phone or computer** (Windows, macOS, Linux, Android, or iOS) on the same Wi-Fi/LAN for initial sideloading—not needed once installed.

---

## Step 1: Enable Developer Mode on Your Samsung TV

1. Open **Apps** on your Samsung TV.
2. Using the remote control, type **`12345`** *(if your remote does not have number buttons, press the `123` button first to open the on-screen number pad)*.
3. In the **Developer Mode** popup:
   - Switch **Developer Mode** to **ON**.
   - Enter the **local IP address** of the computer or phone running Apps2Samsung.
4. Select **OK**, then **restart the TV** by holding the remote's Power button until the Samsung logo appears (or unplugging for 10 seconds).
5. Note your **TV's IP address** under **Settings → General → Network → Network Status**.

---

## Step 2: Get the `.wgt` Package

### Download Prebuilt `.wgt` (Recommended)

1. Go to the [GitHub Releases](https://github.com/tuvalo/tv-companion-for-bluos/releases) page and open the latest **pre-release** (while real-TV testing wraps up).
2. Download `io.github.tuvalo.bluoscompanion_<version>_tizen.wgt` (and optionally verify it against `SHA256SUMS.txt`).

### Build Locally from Source

Requires Node.js `>= 18` (zero npm installs required):

```bash
git clone https://github.com/tuvalo/tv-companion-for-bluos.git
cd tv-companion-for-bluos
npm run build:tizen
```

This outputs `dist/io.github.tuvalo.bluoscompanion_<version>_tizen.wgt` (plus staged directory `dist/tizen/`).

---

## Step 3: Sideload with Apps2Samsung

1. Download and open **[Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung/releases)** ([apps2samsung.com](https://apps2samsung.com)) on Windows, macOS, Linux, Android, or iOS.
2. Connect to your Samsung TV by entering its IP address (or selecting it from the network scan).
3. Choose **Install a file / Custom WGT** and select `io.github.tuvalo.bluoscompanion_<version>_tizen.wgt`.
4. Apps2Samsung automatically handles TV **DUID** detection, certificate signing, and installation onto your TV.
5. Launch **TV Companion for BluOS** from your Samsung TV Apps bar.

> **Alternative for developers:** You can also sign and install `dist/tizen/` manually with the official **Tizen Studio CLI** (`tizen package -t wgt -s <profile>` and `tizen install -n <wgt> -t <device_id>`).

---

## Step 4: Samsung Remote Controls & Setup

Navigate directly between all on-screen strips with the D-pad — the focus highlight auto-fades after 15 s idle for OLED protection, and any arrow press wakes it immediately:

| Button | Action |
| :--- | :--- |
| `◀ / ▶` on View Tabs | Switch editorial views live; past the tab edge crosses straight to Playback / Volume controls |
| `▲` from View Tabs | Climb to the top bar (Player Switcher, Signal Path, Showcase, Settings) |
| `▼` from View Tabs | Browse Explore links or scroll prose (`▲` at the top climbs back to View Tabs) |
| `OK / Enter` | Activate the highlighted control, or unlock a text field in Settings for typing |
| `Back (Return)` | Dismiss keyboard / close overlay / step back in Explore / hide focus ring / exit app |
| Media Keys | Play/Pause, Next, Previous on your BluOS player |

> **Tip:** Typing IP addresses or API keys with the on-screen keyboard is slow — press **`OK`** on the text field first and use the **Samsung SmartThings** mobile app keyboard on your phone (signed into the same Samsung Account; QR codes are shown directly inside the setup wizard) to type or paste. If clipboard paste is unavailable on your TV firmware, a phone keyboard's clipboard bar or a USB/Bluetooth keyboard works cleanly as well.

---

## Step 5: Troubleshooting & Diagnostics

If something does not work as expected, open **Settings (`⚙️`) → 5. System & Maintenance** and include the bottom **Diagnostics** line when opening a GitHub issue. It displays:
- Detected platform (`tizen`) and browser engine version
- TV local IP address
- Active compatibility fallbacks, if any
- Last BluOS connection error or runtime error, if any
