// 開発用Rust CompanionとNative Messaging定義をユーザー領域へ登録する。
// 管理者権限を要求せず、Google ChromeとChrome for Testingの両方へ対応する。
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

if (process.platform !== "darwin") {
    throw new Error("この登録ツールはmacOS専用です。");
}

const root = path.join(__dirname, "..");
const extensionId = process.argv[2] || "pcmdploibdkffomopenpcajnincmajkl";
if (!/^[a-p]{32}$/.test(extensionId)) {
    throw new Error("Chrome拡張IDはa〜pの32文字で指定してください。");
}

const source = path.join(root, "native", "target", "debug", "youyaku-companion");
if (!fs.existsSync(source)) {
    throw new Error("Companionがありません。先に npm run build:companion を実行してください。");
}

const appDirectory = path.join(os.homedir(), "Library", "Application Support", "YouYakuTube");
const executable = path.join(appDirectory, "youyaku-companion");
fs.mkdirSync(appDirectory, { recursive: true, mode: 0o700 });
fs.copyFileSync(source, executable);
fs.chmodSync(executable, 0o755);

const manifest = {
    name: "com.youyakutube.companion",
    description: "YouYakuTube Local Companion",
    path: executable,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`],
};
const browserRoots = [
    path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome"),
    path.join(os.homedir(), "Library", "Application Support", "Google", "ChromeForTesting"),
];
for (const browserRoot of browserRoots) {
    const hostDirectory = path.join(browserRoot, "NativeMessagingHosts");
    fs.mkdirSync(hostDirectory, { recursive: true });
    fs.writeFileSync(
        path.join(hostDirectory, "com.youyakutube.companion.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        { mode: 0o600 },
    );
}

console.log(`Companion installed for Chrome extension ${extensionId}`);
