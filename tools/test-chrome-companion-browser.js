// Chromeへ実拡張とRust Companionを同時に読み込み、Native Messaging境界を
// agent-browserで検証する。Gemini APIや実APIキーには接続しない。
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.join(__dirname, "..");
const extension = path.join(root, "dist", "chrome");
const executable = path.join(
    root,
    "native",
    "target",
    "debug",
    process.platform === "win32" ? "youyaku-companion.exe" : "youyaku-companion",
);
const extensionId = "pcmdploibdkffomopenpcajnincmajkl";
const session = `youyakutube-companion-${process.pid}`;

if (process.platform !== "darwin") {
    // Windows版ChromeはNative Messagingホストをレジストリから探索するため、
    // ユーザー設定を変えない専用テスト登録処理を別途用意する必要がある。
    throw new Error("この分離プロファイルE2E試験は現在macOS専用です。");
}
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "youyakutube-chrome-profile-"));

function run(args, options = {}) {
    const result = spawnSync("agent-browser", ["--session", session, ...args], {
        cwd: root,
        encoding: "utf8",
        timeout: options.timeout || 30000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
}

function evaluate(script) {
    const raw = run(["eval", "--json", script]);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.success, true, parsed.error || raw);
    return parsed.data.result;
}

try {
    assert.ok(fs.existsSync(path.join(extension, "manifest.json")), "Chrome生成物がありません");
    assert.ok(fs.existsSync(executable), "Rust Companionがありません");

    // Chrome for Testingはこのプロファイル直下の定義を読む。テスト終了時に
    // プロファイルごと消すため、ユーザーの通常Chrome設定を変更しない。
    const hosts = path.join(profile, "NativeMessagingHosts");
    fs.mkdirSync(hosts, { recursive: true });
    const hostManifest = {
        name: "com.youyakutube.companion",
        description: "YouYakuTube Local Companion test host",
        path: executable,
        type: "stdio",
        allowed_origins: [`chrome-extension://${extensionId}/`],
    };
    fs.writeFileSync(
        path.join(hosts, "com.youyakutube.companion.json"),
        `${JSON.stringify(hostManifest, null, 2)}\n`,
    );

    run([
        "--profile", profile,
        "--extension", extension,
        "open", `chrome-extension://${extensionId}/popup.html`,
    ], { timeout: 60000 });

    const popup = evaluate(`({
        modelTag: document.querySelector('#model')?.tagName,
        optionCount: document.querySelector('#model')?.options?.length,
        hasRefreshButton: Boolean(document.querySelector('#refresh-models'))
    })`);
    assert.equal(popup.modelTag, "SELECT");
    assert.ok(popup.optionCount >= 1);
    assert.equal(popup.hasRefreshButton, true);
    assert.equal(evaluate("Boolean(document.querySelector('#font-override-family') && document.querySelector('#font-override-size') && document.querySelector('#font-override-stroke'))"), true);
    // 既定のプロンプトは prompts/default-summary.md から入る（R-009）。
    const mdPrompt = fs.readFileSync(path.join(root, "Shared (Extension)/Resources/prompts/default-summary.md"), "utf8")
        .split(/^## プロンプト$/m)[1].split(/^## 書式$/m)[0].trim();
    assert.equal(evaluate("document.querySelector('#prompt').value"), mdPrompt);
    // Chromeでは fontSettings からインストール済みフォントの一覧を作る（R-005）。
    const fontPicker = evaluate(`new Promise((resolve) => setTimeout(() => resolve({
        count: document.querySelector('#font-family-picker').options.length,
        hasHelvetica: [...document.querySelector('#font-family-picker').options].some((option) => option.value === 'Helvetica'),
    }), 800))`);
    assert.ok(fontPicker.count > 20 && fontPicker.hasHelvetica, JSON.stringify(fontPicker));

    const ping = evaluate(`new Promise((resolve) => {
        chrome.runtime.sendNativeMessage(
            "com.youyakutube.companion",
            { type: "ping", requestId: "browser-ping" },
            (response) => resolve(response || { ok: false, error: chrome.runtime.lastError?.message })
        );
    })`);
    assert.equal(ping.ok, true, JSON.stringify(ping));
    assert.equal(ping.requestId, "browser-ping");
    assert.equal(ping.protocolVersion, 2);

    const providers = evaluate(`new Promise((resolve) => {
        chrome.runtime.sendNativeMessage(
            "com.youyakutube.companion",
            { type: "listProviders", requestId: "browser-providers" },
            (response) => resolve(response || { ok: false, error: chrome.runtime.lastError?.message })
        );
    })`);
    assert.equal(providers.ok, true, JSON.stringify(providers));
    assert.ok(providers.providers.some((provider) => provider.id === "gemini"));
    assert.ok(providers.providers.some((provider) => provider.id === "claude"));

    // 設定画面でClaudeへ切り替えると、Companionが返す既定モデルと認証情報ラベルへ
    // 入れ替わることを確認する。保存はしないため、ユーザー設定とAPIキーは変えない。
    const switched = evaluate(`new Promise((resolve) => {
        const select = document.querySelector('#provider');
        select.value = 'claude';
        select.dispatchEvent(new Event('change'));
        setTimeout(() => resolve({
            options: [...select.options].map((option) => option.value),
            model: document.querySelector('#model').value,
            placeholder: document.querySelector('#api-key').placeholder,
            thinkingVisible: !document.querySelector('#claude-options').hidden,
            effortLevels: [...document.querySelector('#model-effort').options].map((option) => option.value),
        }), 300);
    })`);
    assert.ok(switched.options.includes("gemini") && switched.options.includes("claude"), JSON.stringify(switched));
    assert.equal(switched.model, "claude-haiku-5-5", JSON.stringify(switched));
    assert.equal(switched.placeholder, "Claude APIキー", JSON.stringify(switched));
    assert.equal(switched.thinkingVisible, true, JSON.stringify(switched));
    assert.deepEqual(switched.effortLevels, ["", "low", "medium", "high", "xhigh", "max"], JSON.stringify(switched));

    // OSの秘密情報保管庫はChromeプロファイルから独立している。既存APIキーで
    // 実通信しないよう、未知のプロバイダーを渡して新メッセージの解釈だけを確認する。
    const models = evaluate(`new Promise((resolve) => {
        chrome.runtime.sendNativeMessage(
            "com.youyakutube.companion",
            { type: "listModels", provider: "fixture-missing", requestId: "browser-models" },
            (response) => resolve(response || { ok: false, error: chrome.runtime.lastError?.message })
        );
    })`);
    assert.equal(models.ok, false, JSON.stringify(models));
    assert.equal(models.errorKind, "unsupported-provider");
    assert.equal(models.requestId, "browser-models");

    console.log("Chrome extension + Rust Companion: provider and model discovery boundary passed");
} finally {
    // closeが失敗しても一時プロファイルの掃除は続ける。
    spawnSync("agent-browser", ["--session", session, "close"], {
        cwd: root,
        encoding: "utf8",
        timeout: 15000,
    });
    fs.rmSync(profile, { recursive: true, force: true });
}
