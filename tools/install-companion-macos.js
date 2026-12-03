// 開発用Rust CompanionとNative Messaging定義をユーザー領域へ登録する。
// 管理者権限を要求せず、Google ChromeとChrome for Testingの両方へ対応する。
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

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

// キーチェーンの「常に許可」は、実行ファイルの署名の要件（designated requirement）に結び付く。
// cargo の既定の ad-hoc 署名は要件がビルドごとの cdhash になるため、ビルドのたびに
// 「youyaku-companion がキーチェーンの情報を使おうとしています」と再確認される。
// 開発用証明書と固定の識別子で署名し直し、要件を版をまたいで同じにする。
const companionIdentifier = "com.youyakutube.companion";
const identities = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" }).stdout || "";
const identity = (/"(Apple Development: [^"]+)"/.exec(identities) || /"(Developer ID Application: [^"]+)"/.exec(identities) || [])[1];
const sign = spawnSync("codesign", ["--force", "--timestamp=none", "--identifier", companionIdentifier,
    "--sign", identity || "-", executable], { encoding: "utf8" });
if (sign.status !== 0) throw new Error(`Companionの署名に失敗しました: ${sign.stderr}`);
console.log(identity
    ? `Companion signed with "${identity}" (identifier ${companionIdentifier})`
    : "warning: 開発用証明書が無いため ad-hoc 署名です。キーチェーンの確認はビルドごとに出ます。");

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
