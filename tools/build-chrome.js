// Safariと共有するWebExtension資源から、Chrome Manifest V3形式を生成する。
// 生成物はdist/chromeだけへ書き、Xcodeが参照する原本は変更しない。
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const source = path.join(root, "Shared (Extension)", "Resources");
const destination = path.join(root, "dist", "chrome");
const developmentPublicKey = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA5hns54ex/PwacPsJt8ahPQky7XlpEjK9w+B5K6IOGw8Jy0rKq/jCtnsgnufhMUSHaBm9EZeHM7RSikIHDxSX2UbbviF4mb2DcLAEbIG5giT157xxHBgR42zsY93Y+Ypg0sSR2jdypyQJrGWSUK3imnCJyaMcbHmeTm33JW0sEGPeJljUDECkZV1gdGeU3pelUl07N0E+B6TIDPDYUbODKfubRugLKO/HmLNM+4Fbo5yh3Ts1xazYQfp4ToflZgEedqjFJPEoa8i26YJ5hjMdjNVGozSlFMxD1EpdLxXXdnzoxZuo6yVFHzN9VxYONibcBlSSiqO84E0F3dIsk0hR6wIDAQAB";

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

// 未パッケージ拡張のIDを固定し、開発用Native Messaging定義を毎回使えるようにする。
// Chrome Web Storeへ提出するときは環境変数を指定し、Storeが割り当てるIDを使う。
if (process.env.YOUYAKUTUBE_CHROME_STORE !== "1") manifest.key = developmentPublicKey;

// FOT-Budoはライセンス上リポジトリへ同梱しない。ファイルが無い生成物では
// フォントだけを公開資産一覧から外す。ロゴなど他の公開資産は保持する。
const font = path.join(destination, "fonts", "FOT-BudoStd-L.otf");
if (!fs.existsSync(font) && Array.isArray(manifest.web_accessible_resources)) {
    manifest.web_accessible_resources = manifest.web_accessible_resources
        .map(entry => ({
            ...entry,
            resources: entry.resources.filter(resource => resource !== "fonts/FOT-BudoStd-L.otf"),
        }))
        .filter(entry => entry.resources.length > 0);
}

fs.writeFileSync(
    path.join(destination, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
);

console.log(`Chrome extension built: ${path.relative(root, destination)} (v${manifest.version})`);
if (manifest.key) console.log("Development extension ID: pcmdploibdkffomopenpcajnincmajkl");
