// Chromeの実拡張 → background.js → connectNative → Rust Companion → 実Claude API の
// 経路で、要約の途中経過（partialText）が完了前に増えていくことを確かめる。
// 実APIの利用枠を消費するため、既定の試験には含めない。macOS専用。
// 実行: npm run build:chrome && npm run build:companion && YOUYAKU_LIVE=1 node tools/test-chrome-streaming-live.js
// 前提: 設定画面などで Claude のAPIキーを Keychain（com.youyakutube.credentials / claude）へ保存済み。
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

if (process.env.YOUYAKU_LIVE !== "1") {
    console.log("skip: 実APIを使う試験です。YOUYAKU_LIVE=1 を付けて実行してください。");
    process.exit(0);
}

const root = path.join(__dirname, "..");
const extension = path.join(root, "dist", "chrome");
const executable = path.join(root, "native", "target", "debug", "youyaku-companion");
const extensionId = "pcmdploibdkffomopenpcajnincmajkl";
const session = `youyakutube-stream-${process.pid}`;
const model = process.env.YOUYAKU_LIVE_MODEL || "claude-haiku-5-5";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "youyakutube-stream-profile-"));

function run(args, timeout = 30000) {
    const result = spawnSync("agent-browser", ["--session", session, ...args], { cwd: root, encoding: "utf8", timeout });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
}

function evaluate(script, timeout) {
    const parsed = JSON.parse(run(["eval", "--json", script], timeout));
    assert.equal(parsed.success, true, parsed.error);
    return parsed.data.result;
}

// 実在の動画ではない短い字幕。要約が数百文字で終わるよう、内容を絞る。
const transcript = Array.from({ length: 30 }, (_, i) =>
    `[${Math.floor(i * 20 / 60)}:${String(i * 20 % 60).padStart(2, "0")}] ` +
    `第${i + 1}節: Rustの所有権では、値の所有者は常に一人で、所有者がスコープを抜けると値は破棄されます。借用は参照で行い、可変参照は同時に一つだけです。`).join("\n");

try {
    assert.ok(fs.existsSync(path.join(extension, "manifest.json")), "先に npm run build:chrome を実行してください");
    assert.ok(fs.existsSync(executable), "先に npm run build:companion を実行してください");
    const hosts = path.join(profile, "NativeMessagingHosts");
    fs.mkdirSync(hosts, { recursive: true });
    fs.writeFileSync(path.join(hosts, "com.youyakutube.companion.json"), JSON.stringify({
        name: "com.youyakutube.companion",
        description: "YouYakuTube Local Companion streaming test host",
        path: executable,
        type: "stdio",
        allowed_origins: [`chrome-extension://${extensionId}/`],
    }));
    run(["--profile", profile, "--extension", extension, "open", `chrome-extension://${extensionId}/popup.html`], 60000);

    const result = evaluate(`(async () => {
        await chrome.storage.local.set({ aiProvider: ${JSON.stringify(model.startsWith("gemini") ? "gemini" : "claude")}, aiModel: ${JSON.stringify(model)},
            claudeThinking: "off", cacheEnabled: false, compressionRatio: 5 });
        const started = Date.now();
        const first = await chrome.runtime.sendMessage({ type: "summarize", videoId: "streamtest01",
            url: "https://www.youtube.com/watch?v=streamtest01", title: "Rustの所有権",
            transcript: ${JSON.stringify(transcript)}, compressionRatio: 5 });
        if (!first || first.errorKind !== "pending") return { error: "no job", first };
        const partials = [];
        for (;;) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            const job = await chrome.runtime.sendMessage({ type: "getSummaryJob", jobId: first.jobId });
            if (job.errorKind === "pending") {
                const length = (job.partialText || "").length;
                if (length && length !== partials.at(-1)?.length) partials.push({ at: Date.now() - started, length });
                continue;
            }
            return { partials, doneAt: Date.now() - started, ok: job.ok, error: job.error,
                errorKind: job.errorKind, textLength: (job.text || "").length,
                head: (job.text || "").slice(0, 12), text: job.text || "" };
        }
    })()`, 240000);

    console.log(JSON.stringify({ model, firstPartialMs: result.partials?.[0]?.at, partialCount: result.partials?.length,
        doneMs: result.doneAt, ok: result.ok, errorKind: result.errorKind, textLength: result.textLength }));
    assert.equal(result.ok, true, JSON.stringify(result));
    // 途中経過はClaudeだけ（Geminiは一括で返す）。
    if (!model.startsWith("gemini")) {
        assert.ok(result.partials.length >= 2, "途中経過が2回以上届くこと");
        assert.ok(result.partials[0].at < result.doneAt, "最初の途中経過が完了より前に届くこと");
    }
    assert.ok(/^\{\s*"summary"/.test(result.text), `概要から書かれること: ${result.head}`);
    // prompts/default-summary.md の書式（R-009）: ポイントのタイトルと、他のテーマの結論の配列。
    const data = JSON.parse(result.text);
    assert.ok(data.key_points.length && data.key_points.every((item) => item.title && item.point), JSON.stringify(data.key_points[0]));
    assert.ok(Array.isArray(data.other_conclusions), "other_conclusions が配列で返ること");
    console.log(JSON.stringify({ firstPoint: data.key_points[0], conclusion: data.conclusion, otherConclusions: data.other_conclusions }).slice(0, 600));
    console.log("Chrome extension → Companion → Claude streaming: partial summaries arrived before completion");
} finally {
    spawnSync("agent-browser", ["--session", session, "close"], { cwd: root, encoding: "utf8", timeout: 15000 });
    fs.rmSync(profile, { recursive: true, force: true });
}
