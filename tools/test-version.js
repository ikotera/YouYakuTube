// アプリ・機能拡張・画面表示のバージョンが食い違ったまま配布されるのを防ぐ。
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const read = file => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const version = JSON.parse(read("Shared (Extension)/Resources/manifest.json")).version;
const packageVersion = JSON.parse(read("package.json")).version;
const cargoVersion = read("native/Cargo.toml").match(/^version = "([\d.]+)"$/m)?.[1];
const project = read("YouYakuTube.xcodeproj/project.pbxproj");
const marketing = [...project.matchAll(/MARKETING_VERSION = ([\d.]+);/g)].map(m => m[1]);
const builds = [...project.matchAll(/CURRENT_PROJECT_VERSION = (\d+);/g)].map(m => m[1]);
assert.equal(marketing.length, 8);
assert.ok(marketing.every(v => v === version));
assert.equal(builds.length, 8);
assert.equal(new Set(builds).size, 1);
assert.equal(packageVersion, version);
assert.equal(cargoVersion, version);
assert.ok(read("Shared (Extension)/Resources/popup.html").includes(`>v${version}</p>`));
assert.ok(read("README.md").includes(`現行版 \`v${version}\``));
const releaseManifest = JSON.parse(read("release/chrome-extension/manifest.json"));
assert.equal(releaseManifest.version, version);
assert.ok(releaseManifest.key, "ローカル配布版は固定Chrome拡張IDを維持する");
assert.ok(read("release/README.md").includes("release/chrome-extension"));
for (const size of [16, 32, 48, 64, 96, 128, 256, 512]) {
    assert.ok(fs.existsSync(path.join(__dirname, "..", `Shared (Extension)/Resources/images/icon-${size}.png`)));
}
assert.ok(fs.existsSync(path.join(__dirname, "..", "Shared (Extension)/Resources/images/youyakutube-logo.png")));
console.log(`version consistency: v${version}, build ${builds[0]}`);
