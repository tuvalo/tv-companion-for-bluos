# Samsung Tizen TV Setup & Sideloading Guide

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

1. Go to the [GitHub Releases](https://github.com/tuvalo/tv-companion-for-bluos/releases) page.
2. Download `io.github.tuvalo.bluoscompanion_<version>_tizen.wgt` (and optionally verify it against `SHA256SUMS.txt`).

### Build Locally from Source

Requires Node.js `>= 18` (zero npm installs required):

```bash
git clone https://github.com/tuvalo/tv-companion-for-bluos.git
cd tv-companion-for-bluos
npm run build:tizen
```

This outputs `dist/io.github.tuvalo.bluoscompanion_1.1.0_tizen.wgt` (plus staged directory `dist/tizen/`).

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

On launch, the app starts in a clean listening view with no persistent selection highlight:

| Mode | Button | Action |
| :--- | :--- | :--- |
| **Listening View (default)** | `◀ / ▶` | Switch between editorial views |
| | `▲ / ▼` | Scroll long lyrics, stories, credits, or bios |
| | `OK / Enter` | Show the selection highlight to interact with buttons, tabs, or liner-note links |
| | `Back (Return)` | Close an open overlay, step back in Explore, exit Showcase, or open the exit prompt |
| **Selection Mode** | `▲ ▼ ◀ ▶` | Move between controls (automatically hides after 15 s idle) |
| | `OK / Enter` | Activate the highlighted control |
| | `Back (Return)` | Hide the selection highlight and return to the listening view |
| **Anywhere** | Media Keys | Play/Pause, Next, Previous on your BluOS player |

> **Tip:** Typing IP addresses or API keys with the on-screen keyboard is slow—use the **Samsung SmartThings** mobile app keyboard on your phone (QR codes are shown directly inside the setup wizard).

---

## Step 5: Troubleshooting & Diagnostics

If something does not work as expected, open **Settings (`⚙️`) → 5. System & Maintenance** and include the bottom **Diagnostics** line when opening a GitHub issue. It displays:
- Detected platform (`tizen`) and browser engine version
- TV local IP address
- Active compatibility fallbacks, if any
- Last BluOS connection error or runtime error, if any
