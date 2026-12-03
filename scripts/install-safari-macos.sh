#!/bin/sh
# 署名付き Release ビルドを /Applications へ入れ替え、Safari に登録する。
# ビルド用フォルダーに残った同じ拡張（同じバンドルID）の登録を外し、
# Safari の機能拡張一覧に YouYakuTube が2つ並ばないようにする。
# 使い方: scripts/install-safari-macos.sh <ビルドした YouYakuTube.app>
set -eu

built_app="${1:?ビルドした YouYakuTube.app のパスを指定してください}"
installed_app="/Applications/YouYakuTube.app"
lsregister="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

osascript -e 'tell application "YouYakuTube" to quit' >/dev/null 2>&1 || true
ditto "${built_app}" "${installed_app}"

# /Applications 以外に登録された YouYakuTube.app（Xcode や試験のビルド成果物）の登録を外す。
# ファイルは消さない。
"${lsregister}" -dump 2>/dev/null \
    | sed -n 's/^path: *\(.*YouYakuTube\.app\) (0x[0-9a-f]*)$/\1/p' \
    | sort -u \
    | while IFS= read -r app; do
        if [ "${app}" != "${installed_app}" ]; then
            "${lsregister}" -u "${app}" >/dev/null 2>&1 || true
            pluginkit -r "${app}/Contents/PlugIns/YouYakuTube Extension.appex" >/dev/null 2>&1 || true
            echo "unregistered: ${app}"
        fi
    done

"${lsregister}" -f "${installed_app}"
open "${installed_app}"
sleep 3
pluginkit -mAvvv -p com.apple.Safari.web-extension 2>/dev/null | grep -A3 "YouYakuTube.Extension(" | grep -E "Extension\(|Path"
