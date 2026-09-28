#!/bin/sh

# FOT-Budo はライセンス上リポジトリへ同梱しない。
# 開発Macへ正規インストール済みの場合だけ、ビルド成果物の機能拡張へコピーする。
set -eu

font_name="FOT-BudoStd-L.otf"
font_source=""

for candidate in "${HOME}/Library/Fonts/${font_name}" "/Library/Fonts/${font_name}"; do
    if [ -f "${candidate}" ]; then
        font_source="${candidate}"
        break
    fi
done

font_dir="${TARGET_BUILD_DIR}/${UNLOCALIZED_RESOURCES_FOLDER_PATH}/fonts"
font_destination="${font_dir}/${font_name}"

if [ -n "${font_source}" ]; then
    mkdir -p "${font_dir}"
    /usr/bin/ditto "${font_source}" "${font_destination}"
    echo "Bundled locally installed ${font_name}."
else
    # 前回ビルドの残骸があると、フォント未導入環境でも同梱済みに見えるため削除する。
    rm -f "${font_destination}"
    echo "warning: ${font_name} is not installed; summary text will use the system font."
fi
