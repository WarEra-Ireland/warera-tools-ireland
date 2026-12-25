#!/usr/bin/env bash
# Pass an already paired serial from adb devices. Rebuild with
# extension/build.sh firefox in another terminal, press R here if the watcher
# missed the rebuild, then refresh the game tab to clear the old content script.
set -euo pipefail
cd "$(dirname "$0")/.."
serial=${1:-${ANDROID_SERIAL:-}}
if [[ -z $serial ]]; then
  serial=$(adb get-serialno)
fi
adb -s "$serial" get-state | grep -qx device
bash extension/build.sh firefox
exec npx --yes web-ext@10.10.0 run -t firefox-android --adb-device "$serial" \
  --firefox-apk "${FIREFOX_APK:-org.mozilla.firefox}" --source-dir extension/dist/firefox
