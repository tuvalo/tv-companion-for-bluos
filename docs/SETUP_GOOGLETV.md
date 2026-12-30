# Google TV / Android TV Setup & Sideloading Guide (Beta)

This guide walks through installing **TV Companion for BluOS** onto a **Google TV or Android TV 10+** television or streaming box.

> **Compatibility:** **Google TV & Android TV 10 and newer** — including Sony Bravia (2020+), Philips OLED/Ambilight, TCL & Hisense Google TV models, **Nvidia Shield TV / Shield Pro**, **Chromecast with Google TV**, **Google TV Streamer (4K)**, and **Walmart onn. 4K / Pro**.
>
> Older Android 8–9 devices are not supported because their System WebView stopped receiving updates.
>
> **Seamless Upgrades:** Future updates install directly over older versions without losing your settings, player IP, or API keys.

---

## Prerequisites

- **Google TV or Android TV running Android 10+** (check under **Settings → System → About → Android TV OS version**).
- **BluOS-enabled player/amplifier** (e.g., Bluesound NODE/POWERNODE, NAD, PSB, DALI) on the same local network.

---

## Method 1: Install Directly on the TV with Downloader (Easiest — No Computer Needed)

1. Open the **Google Play Store** on your TV, search for **Downloader by AFTVnews**, and install it.
2. Allow **Downloader** to install apps:
   - **Google TV:** Go to **Settings → System → About**, press **`OK`** on **Android TV OS build** 7 times to enable Developer options, then go to **Settings → Apps → Security & Restrictions → Unknown sources** and toggle **Downloader** ON.
   - **Android TV (including Nvidia Shield):** Go to **Settings → Device Preferences → Security & restrictions → Unknown sources** and toggle **Downloader** ON.
3. Open **Downloader** and enter:
   `https://github.com/tuvalo/tv-companion-for-bluos/releases`
4. Scroll to the latest release and select `io.github.tuvalo.bluoscompanion_<version>_googletv.apk` to download it.
5. Select **Install**, then **Open** (or launch **TV Companion for BluOS** from your TV Apps row).
6. You can delete the downloaded `.apk` inside Downloader afterward to free up storage.

> **Note:** On newer Google TV software, installing an app from outside the Play Store may show an extra confirmation prompt in Developer Options. If you prefer to skip that, use Method 2 (ADB) below.

---

## Method 2: Install via ADB (Optional — From a Computer)

1. On your TV, enable **Developer options** (press **`OK`** on **Android TV OS build** 7 times under **About**), then turn on **USB debugging** (or **Network debugging** / **Wireless debugging**).
2. Note your TV's IP address under **Settings → Network & Internet**.
3. Download `io.github.tuvalo.bluoscompanion_<version>_googletv.apk` from [GitHub Releases](https://github.com/tuvalo/tv-companion-for-bluos/releases).
4. From a computer on the same network, run:

```bash
adb connect <TV_IP>:5555
adb install -r io.github.tuvalo.bluoscompanion_<version>_googletv.apk
```

---

## Google TV / Android TV Remote Controls

Navigate directly between all on-screen strips with the D-pad — the focus highlight auto-fades after 15 s idle for OLED protection, and any arrow press wakes it immediately:

| Button | Action |
| :--- | :--- |
| `◀ / ▶` on View Tabs | Switch editorial views live; past the tab edge crosses straight to Playback / Volume controls |
| `▲` from View Tabs | Climb to the top bar (Player Switcher, Signal Path, Showcase, Settings) |
| `▼` from View Tabs | Browse Explore links or scroll lyrics, stories, credits, or bios (`▲` at the top climbs back to View Tabs) |
| `OK / Enter` | Activate the highlighted control, or unlock a text field in Settings for typing |
| `Back` | Dismiss keyboard / close overlay / step back in Explore / hide focus ring / exit app |
| Media Keys | Play/Pause, Next, Previous on your BluOS player |

> **Tip:** Typing IP addresses or API keys with the TV on-screen keyboard is slow — install the **Google TV** (or **Google Home**) mobile app on your phone (QR codes are shown directly inside the setup wizard), connect to your TV over Wi-Fi, press **`OK`** on the text field on the TV, and paste text from your phone clipboard using the app's remote keyboard.

---

## Troubleshooting & Diagnostics

If something does not work as expected, open **Settings (`⚙️`) → 5. System & Maintenance** and include the bottom **Diagnostics** line when opening a GitHub issue. It displays:
- Detected platform (`androidtv`) and browser engine version
- TV local IP address
- Active compatibility fallbacks, if any
- Last BluOS connection error or runtime error, if any
