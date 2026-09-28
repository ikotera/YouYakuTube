// 複数PCへコピーする、コミット可能なChrome機能拡張フォルダを再生成する。
// 開発用distとは分離し、release以下にソースと同じバージョンの完成物だけを残す。
"use strict";

const path = require("node:path");
const { buildChromeExtension } = require("./build-chrome");

const root = path.join(__dirname, "..");
const destination = path.join(root, "release", "chrome-extension");

// 固定公開鍵を含めることで、コピー先PCでも拡張IDを一定に保つ。
// このIDはNative Messagingの許可元に使うため、ローカル配布では省略できない。
const manifest = buildChromeExtension(destination);
console.log(`Release folder ready: release/chrome-extension (v${manifest.version})`);
