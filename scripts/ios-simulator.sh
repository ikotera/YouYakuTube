#!/bin/sh

# Apple Developer Program 加入前でも、iOS Simulator のローカル ad-hoc 署名で
# Safari Web Extension を build / install / launch できるようにする開発用ランナー。
set -eu

action="${1:-all}"
requested_udid="${2:-${SIMULATOR_UDID:-}}"
derived_data_path="${DERIVED_DATA_PATH:-${TMPDIR:-/tmp}/YouYakuTube-iOS-DerivedData}"
project="YouYakuTube.xcodeproj"
scheme="YouYakuTube (iOS)"
bundle_id="com.ikotera.YouYakuTube"
app_path="${derived_data_path%/}/Build/Products/Debug-iphonesimulator/YouYakuTube.app"

select_simulator_udid() {
    if [ -n "${requested_udid}" ]; then
        printf '%s\n' "${requested_udid}"
        return
    fi

    xcrun simctl list devices available -j | /usr/bin/python3 -c '
import json
import sys

data = json.load(sys.stdin)
devices = [device for runtime in data.get("devices", {}).values() for device in runtime]
booted = [device for device in devices if device.get("state") == "Booted" and device.get("name", "").startswith("iPhone")]
candidates = booted or [device for device in devices if device.get("name", "").startswith("iPhone")]
if not candidates:
    raise SystemExit("利用可能な iPhone Simulator がありません。")
print(candidates[-1]["udid"])
'
}

udid="$(select_simulator_udid)"

build_app() {
    xcodebuild \
        -project "${project}" \
        -scheme "${scheme}" \
        -configuration Debug \
        -destination "platform=iOS Simulator,id=${udid}" \
        -derivedDataPath "${derived_data_path}" \
        build
}

boot_simulator() {
    xcrun simctl boot "${udid}" 2>/dev/null || true
    xcrun simctl bootstatus "${udid}" -b
}

install_app() {
    if [ ! -d "${app_path}" ]; then
        echo "error: ${app_path} がありません。先に build を実行してください。" >&2
        exit 1
    fi
    xcrun simctl install "${udid}" "${app_path}"
}

launch_app() {
    xcrun simctl launch "${udid}" "${bundle_id}"
}

case "${action}" in
    build)
        build_app
        ;;
    install)
        boot_simulator
        install_app
        ;;
    launch)
        boot_simulator
        launch_app
        ;;
    all)
        build_app
        boot_simulator
        install_app
        launch_app
        ;;
    *)
        echo "usage: scripts/ios-simulator.sh [build|install|launch|all] [SIMULATOR_UDID]" >&2
        exit 2
        ;;
esac

echo "Simulator UDID: ${udid}"
echo "App: ${app_path}"
echo "次に Simulator の Safari で More (…) > Extensions から YouYakuTube を有効にしてください。"
