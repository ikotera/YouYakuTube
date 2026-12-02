// Safariと共有するWebExtension資源から、Chrome Manifest V3形式を生成する。
// 既定では開発用distへ書くが、配布用スクリプトから任意の出力先へ再利用できる。
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const source = path.join(root, "Shared (Extension)", "Resources");
const developmentPublicKey = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA5hns54ex/PwacPsJt8ahPQky7XlpEjK9w+B5K6IOGw8Jy0rKq/jCtnsgnufhMUSHaBm9EZeHM7RSikIHDxSX2UbbviF4mb2DcLAEbIG5giT157xxHBgR42zsY93Y+Ypg0sSR2jdypyQJrGWSUK3imnCJyaMcbHmeTm33JW0sEGPeJljUDECkZV1gdGeU3pelUl07N0E+B6TIDPDYUbODKfubRugLKO/HmLNM+4Fbo5yh3Ts1xazYQfp4ToflZgEedqjFJPEoa8i26YJ5hjMdjNVGozSlFMxD1EpdLxXXdnzoxZuo6yVFHzN9VxYONibcBlSSiqO84E0F3dIsk0hR6wIDAQAB";

function buildChromeExtension(destination, { chromeStore = false } = {}) {
    fs.rmSync(destination, { recursive: true, force: true });
    fs.mkdirSync(destination, { recursive: true });
    fs.cpSync(source, destination, {
        recursive: true,
        filter: (entry) => path.basename(entry) !== ".DS_Store" && path.basename(entry) !== "manifest.json",
    });

    const manifest = JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8"));
    manifest.background = {
        service_worker: "background.js",
        type: "module",
    };

    // 未パッケージ拡張のIDを固定し、全PCで同じNative Messaging定義を使えるようにする。
    // Chrome Web Storeへ提出するときだけ公開鍵を除き、Storeが割り当てるIDを使う。
    if (!chromeStore) manifest.key = developmentPublicKey;

    // FOT-Budoはライセンス上リポジトリへ同梱しない。ファイルが無いフォントだけを
    // 公開資産一覧から外す。ロゴなど他の公開資産は保持する。
    if (Array.isArray(manifest.web_accessible_resources)) {
        manifest.web_accessible_resources = manifest.web_accessible_resources
            .map(entry => ({
                ...entry,
                resources: entry.resources.filter(resource =>
                    !resource.startsWith("fonts/") || fs.existsSync(path.join(destination, resource))),
            }))
            .filter(entry => entry.resources.length > 0);
    }

    // 「文字の表示」でインストール済みフォントの一覧を出すため（Chrome・Edgeだけの権限。
    // Safariは同じ一覧をネイティブ処理から受け取る）。
    manifest.permissions = [...new Set([...(manifest.permissions || []), "fontSettings"])];

    fs.writeFileSync(
        path.join(destination, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
    );

    console.log(`Chrome extension built: ${path.relative(root, destination)} (v${manifest.version})`);
    if (manifest.key) console.log("Development extension ID: pcmdploibdkffomopenpcajnincmajkl");
    return manifest;
}

if (require.main === module) {
    buildChromeExtension(path.join(root, "dist", "chrome"), {
        chromeStore: process.env.YOUYAKUTUBE_CHROME_STORE === "1",
    });
}

module.exports = { buildChromeExtension };
