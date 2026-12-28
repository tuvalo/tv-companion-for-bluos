#!/usr/bin/env bash
set -euo pipefail

APP_DIR_PROD="/opt/bluos/tizen"
APP_DIR_DEMO="/opt/bluos/tizen-demo"
CERT_DIR="/certificates"
OUT_DIR="/out"
WORK_DIR="/tmp/bluos-tizen-work"
PROFILE_NAME="BluOSCompanionProfile"
DEFAULT_CERT_PASS="bluostv1234"
SDB_PORT="26101"

TV_IP=""
CERT_PASS=""
WITH_DEMO="${WITH_DEMO:-0}"
PACKAGE_ONLY=0

print_usage() {
  cat <<'EOF'
TV Companion for BluOS — Samsung Tizen TV Installer

Usage:
  # Tizen 5.0-7.0 (2019-2023, e.g. Q60R): auto-generates certificate & installs
  docker run --rm ghcr.io/tuvalo/tv-companion-for-bluos-tizen <TV_IP>

  # Tizen 8.0+ (2024+ / One UI): mount your Samsung Developer .p12 certificates
  docker run --rm -v "$(pwd)/tizen-certs:/certificates" \
    ghcr.io/tuvalo/tv-companion-for-bluos-tizen <TV_IP> <CERT_PASSWORD>

  # Package signed .wgt only (e.g. for Samsung Remote Test Lab)
  docker run --rm -v "$(pwd)/out:/out" \
    ghcr.io/tuvalo/tv-companion-for-bluos-tizen --package-only [--with-demo]

Options:
  --with-demo     Use demo build with simulated BluOS playback (for Remote Test Lab)
  --package-only  Sign & export /out/TVCompanionForBluOS.wgt without connecting to a TV
  -h, --help      Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      print_usage
      exit 0
      ;;
    --with-demo)
      WITH_DEMO=1
      shift
      ;;
    --package-only)
      PACKAGE_ONLY=1
      shift
      ;;
    *)
      if [[ -z "${TV_IP}" && "${PACKAGE_ONLY}" -eq 0 ]]; then
        TV_IP="$1"
      elif [[ -z "${CERT_PASS}" ]]; then
        CERT_PASS="$1"
      else
        echo "Unexpected argument: $1" >&2
        print_usage >&2
        exit 2
      fi
      shift
      ;;
  esac
done

if [[ "${PACKAGE_ONLY}" -eq 0 && -z "${TV_IP}" ]]; then
  echo "Error: TV IP address is required (or pass --package-only)." >&2
  print_usage >&2
  exit 2
fi

if [[ "${WITH_DEMO}" == "1" ]]; then
  SRC_DIR="${APP_DIR_DEMO}"
  echo "[tizen-installer] Using DEMO build (simulated BluOS playback)."
else
  SRC_DIR="${APP_DIR_PROD}"
  echo "[tizen-installer] Using PRODUCTION build (live BluOS LAN player)."
fi

rm -rf "${WORK_DIR}"
mkdir -p "${WORK_DIR}/app" "${WORK_DIR}/certs" "${WORK_DIR}/pkg"
cp -a "${SRC_DIR}/." "${WORK_DIR}/app/"

DEVICE_TARGET=""
if [[ "${PACKAGE_ONLY}" -eq 0 ]]; then
  echo "[tizen-installer] Connecting to Samsung TV at ${TV_IP}:${SDB_PORT}..."
  sdb kill-server >/dev/null 2>&1 || true
  sdb start-server >/dev/null 2>&1 || true
  sdb connect "${TV_IP}:${SDB_PORT}"

  DEVICE_TARGET="$(sdb devices | awk -v ip="${TV_IP}" '$1 ~ ip && $2 == "device" {print $1; exit}')"
  if [[ -z "${DEVICE_TARGET}" ]]; then
    echo "Error: Could not connect to Samsung TV at ${TV_IP}:${SDB_PORT}." >&2
    echo "Checklist:" >&2
    echo "  1. Open Apps on your TV, type 12345, enable Developer Mode, enter this PC's IP." >&2
    echo "  2. Hold the TV remote power button until the Samsung logo appears to reboot." >&2
    echo "  3. Confirm this computer and TV are on the same LAN subnet." >&2
    sdb devices >&2 || true
    exit 1
  fi
  echo "[tizen-installer] Connected to device: ${DEVICE_TARGET}"
  sdb -s "${DEVICE_TARGET}" capability 2>/dev/null | grep -E "platform_version|profile_name|device_name" || true
  DUID="$(sdb -s "${DEVICE_TARGET}" shell 0 getduid 2>/dev/null | tr -d '\r\n' || true)"
  if [[ -n "${DUID}" ]]; then
    echo "[tizen-installer] TV DUID: ${DUID}"
  fi
fi

# Helper to escape XML attribute values (for passwords containing &, <, >, ")
xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  printf '%s' "$s"
}

# Configure certificate profile directly at Tizen CLI's default profiles.xml path
# with plaintext password attributes so headless containers never fail on missing
# desktop keyrings (gnome-keyring / libsecret).
PROFILES_DIR="${HOME}/tizen-studio-data/profile"
PROFILES_XML="${PROFILES_DIR}/profiles.xml"
mkdir -p "${PROFILES_DIR}"
ACTIVE_PROFILE="${PROFILE_NAME}"

DEFAULT_DIST_CA="${TIZEN_HOME}/tools/certificate-generator/certificates/distributor/tizen-distributor-ca.cer"
DEFAULT_DIST_P12="${TIZEN_HOME}/tools/certificate-generator/certificates/distributor/tizen-distributor-signer.p12"
DEFAULT_DIST_PASS="tizenpkcs12passfordsigner"

if [[ -f "${CERT_DIR}/profiles.xml" ]]; then
  echo "[tizen-installer] Using mounted ${CERT_DIR}/profiles.xml."
  cp -f "${CERT_DIR}/profiles.xml" "${PROFILES_XML}"
  ACTIVE_PROFILE="$(grep -oE 'active="[^"]+"' "${PROFILES_XML}" | head -n 1 | sed 's/active="//;s/"//' || true)"
  if [[ -z "${ACTIVE_PROFILE}" ]]; then
    ACTIVE_PROFILE="$(grep -oE 'name="[^"]+"' "${PROFILES_XML}" | head -n 1 | sed 's/name="//;s/"//' || echo "${PROFILE_NAME}")"
  fi
elif [[ -f "${CERT_DIR}/author.p12" && -f "${CERT_DIR}/distributor.p12" ]]; then
  if [[ -z "${CERT_PASS}" ]]; then
    echo "Error: Certificate password is required when mounting author.p12 and distributor.p12." >&2
    exit 2
  fi
  echo "[tizen-installer] Registering mounted Samsung .p12 certificates..."
  ESC_PASS="$(xml_escape "${CERT_PASS}")"
  DIST_CA_ATTR=""
  if [[ -f "${CERT_DIR}/distributor.cer" ]]; then
    DIST_CA_ATTR="${CERT_DIR}/distributor.cer"
  elif [[ -f "${CERT_DIR}/vd_tizen_dev_public2.crt" ]]; then
    DIST_CA_ATTR="${CERT_DIR}/vd_tizen_dev_public2.crt"
  fi
  cat <<EOF > "${PROFILES_XML}"
<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<profiles active="${ACTIVE_PROFILE}" version="3.1">
<profile name="${ACTIVE_PROFILE}">
<profileitem ca="" distributor="0" key="${CERT_DIR}/author.p12" password="${ESC_PASS}" rootca=""/>
<profileitem ca="${DIST_CA_ATTR}" distributor="1" key="${CERT_DIR}/distributor.p12" password="${ESC_PASS}" rootca=""/>
<profileitem ca="" distributor="2" key="" password="" rootca=""/>
</profile>
</profiles>
EOF
else
  PASS_TO_USE="${CERT_PASS:-${DEFAULT_CERT_PASS}}"
  ESC_PASS="$(xml_escape "${PASS_TO_USE}")"
  echo "[tizen-installer] Generating local Tizen author certificate (Tizen 5.0-7.0)..."
  tizen certificate \
    -a "${PROFILE_NAME}" \
    -p "${PASS_TO_USE}" \
    -f author \
    -c US \
    -s CA \
    -ct MountainView \
    -o BluOSCompanion \
    -u TV \
    -n "TV Companion for BluOS" \
    -e "dev@example.invalid" \
    -- "${WORK_DIR}/certs"
  cat <<EOF > "${PROFILES_XML}"
<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<profiles active="${ACTIVE_PROFILE}" version="3.1">
<profile name="${ACTIVE_PROFILE}">
<profileitem ca="" distributor="0" key="${WORK_DIR}/certs/author.p12" password="${ESC_PASS}" rootca=""/>
<profileitem ca="${DEFAULT_DIST_CA}" distributor="1" key="${DEFAULT_DIST_P12}" password="${DEFAULT_DIST_PASS}" rootca=""/>
<profileitem ca="" distributor="2" key="" password="" rootca=""/>
</profile>
</profiles>
EOF
fi

echo "[tizen-installer] Packaging & signing .wgt with profile '${ACTIVE_PROFILE}'..."
tizen package -t wgt -s "${ACTIVE_PROFILE}" -o "${WORK_DIR}/pkg" -- "${WORK_DIR}/app"

WGT_FILE="$(find "${WORK_DIR}/pkg" -maxdepth 1 -name '*.wgt' | head -n 1)"
if [[ -z "${WGT_FILE}" || ! -f "${WGT_FILE}" ]]; then
  echo "Error: Failed to locate packaged .wgt file." >&2
  exit 1
fi

# Verify both W3C XML signatures were actually embedded
if ! unzip -l "${WGT_FILE}" | grep -q "author-signature.xml" || ! unzip -l "${WGT_FILE}" | grep -q "signature1.xml"; then
  echo "Error: Packaged .wgt is missing author-signature.xml or signature1.xml." >&2
  exit 1
fi

if [[ "${PACKAGE_ONLY}" -eq 1 ]]; then
  mkdir -p "${OUT_DIR}"
  DEST_NAME="TVCompanionForBluOS.wgt"
  if [[ "${WITH_DEMO}" == "1" ]]; then
    DEST_NAME="TVCompanionForBluOS_demo.wgt"
  fi
  cp -f "${WGT_FILE}" "${OUT_DIR}/${DEST_NAME}"
  echo "[tizen-installer] Exported signed widget to ${OUT_DIR}/${DEST_NAME}"
  exit 0
fi

echo "[tizen-installer] Installing ${WGT_FILE} onto ${DEVICE_TARGET}..."
INSTALL_LOG="$(mktemp)"
set +e
tizen install -n "${WGT_FILE}" -t "${DEVICE_TARGET}" 2>&1 | tee "${INSTALL_LOG}"
INSTALL_RC="${PIPESTATUS[0]}"
set -e

if [[ "${INSTALL_RC}" -ne 0 ]]; then
  if grep -qiE "Invalid certificate chain|signature|check certificate" "${INSTALL_LOG}"; then
    echo "" >&2
    echo "========================================================================" >&2
    echo "  Samsung TV rejected the auto-generated certificate signature." >&2
    echo "  Tizen 8.0+ (2024+ / One UI) TVs require a Samsung Developer certificate" >&2
    echo "  bound to your TV's DUID. Place author.p12 + distributor.p12 in a" >&2
    echo "  folder and re-run with:" >&2
    echo "    docker run --rm -v \"\$(pwd)/tizen-certs:/certificates\" \\" >&2
    echo "      ghcr.io/tuvalo/tv-companion-for-bluos-tizen ${TV_IP} <CERT_PASSWORD>" >&2
    echo "========================================================================" >&2
  fi
  rm -f "${INSTALL_LOG}"
  exit "${INSTALL_RC}"
fi

rm -f "${INSTALL_LOG}"
echo "[tizen-installer] Success! Launch 'TV Companion for BluOS' from your Samsung TV Apps bar."
