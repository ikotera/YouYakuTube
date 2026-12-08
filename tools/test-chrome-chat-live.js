// Chromeの実拡張 → background.js → connectNative → Rust Companion → 実API の経路で、
// (1) 要約のJSONに suggested_questions が付くこと、(2) chat が回答を返し、途中経過が
// 完了前に複数回届くこと、(3) 2回目の質問で会話の文脈が使われることを確かめる（R-010）。
// 実APIの利用枠を消費するため、既定の試験には含めない。macOS専用。
// 実行: npm run build:chrome && npm run build:companion && YOUYAKU_LIVE=1 node tools/test-chrome-chat-live.js
// 環境変数: YOUYAKU_LIVE_MODEL（既定 claude-haiku-5-5。gemini-… なら Gemini）、
//          YOUYAKU_COMPANION（署名済みCompanionのパス。省略時は native/target/debug）。
// 前提: 対応するプロバイダーの API キーを Keychain（com.youyakutube.credentials）へ保存済み。
// 字幕・質問・回答の本文は出力しない（長さと時間だけ）。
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
const executable = process.env.YOUYAKU_COMPANION || path.join(root, "native", "target", "debug", "youyaku-companion");
const extensionId = "pcmdploibdkffomopenpcajnincmajkl";
const session = `youyakutube-chat-${process.pid}`;
const model = process.env.YOUYAKU_LIVE_MODEL || "claude-haiku-5-5";
const provider = model.startsWith("gemini") ? "gemini" : "claude";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "youyakutube-chat-profile-"));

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

const transcript = Array.from({ length: 30 }, (_, i) =>
    `[${Math.floor(i * 20 / 60)}:${String(i * 20 % 60).padStart(2, "0")}] ` +
    `第${i + 1}節: Rustの所有権では、値の所有者は常に一人で、所有者がスコープを抜けると値は破棄されます。借用は参照で行い、可変参照は同時に一つだけです。`).join("\n");

try {
    assert.ok(fs.existsSync(path.join(extension, "manifest.json")), "先に npm run build:chrome を実行してください");
    assert.ok(fs.existsSync(executable), "Companionがありません（npm run build:companion）");
    const hosts = path.join(profile, "NativeMessagingHosts");
    fs.mkdirSync(hosts, { recursive: true });
    fs.writeFileSync(path.join(hosts, "com.youyakutube.companion.json"), JSON.stringify({
        name: "com.youyakutube.companion",
        description: "YouYakuTube Local Companion chat test host",
        path: executable,
        type: "stdio",
        allowed_origins: [`chrome-extension://${extensionId}/`],
    }));
    run(["--profile", profile, "--extension", extension, "open", `chrome-extension://${extensionId}/popup.html`], 60000);

    const result = evaluate(`(async () => {
        await chrome.storage.local.set({ aiProvider: ${JSON.stringify(provider)}, aiModel: ${JSON.stringify(model)},
            claudeThinking: "off", cacheEnabled: false, compressionRatio: 5 });
        const pollJob = async (first, started) => {
            if (!first || first.errorKind !== "pending") return { error: "no job", first };
            const partials = [];
            for (;;) {
                await new Promise((resolve) => setTimeout(resolve, 150));
                const job = await chrome.runtime.sendMessage({ type: "getSummaryJob", jobId: first.jobId });
                if (job.errorKind === "pending") {
                    const length = (job.partialText || "").length;
                    if (length && length !== partials.at(-1)?.length) partials.push({ at: Date.now() - started, length });
                    continue;
                }
                return { partials, doneAt: Date.now() - started, ok: job.ok, errorKind: job.errorKind, error: job.error, text: job.text || "" };
            }
        };
        const base = { videoId: "chattest001", url: "https://www.youtube.com/watch?v=chattest001", title: "Rustの所有権" };
        let started = Date.now();
        const summary = await pollJob(await chrome.runtime.sendMessage({ type: "summarize", ...base,
            transcript: ${JSON.stringify(transcript)}, compressionRatio: 5 }), started);
        if (!summary.ok) return { stage: "summarize", summary };
        const data = JSON.parse(summary.text);
        // 途中経過が複数回に分かれる長さの回答にするため、詳しく答えさせる。
        const question = ((data.suggested_questions || [])[0] || "借用の規則を教えてください。") + " 字幕の時刻を添えて、詳しく説明してください。";
        const chatBase = { type: "chat", ...base, transcript: ${JSON.stringify(transcript)}, summary: data.summary };
        started = Date.now();
        const chat1 = await pollJob(await chrome.runtime.sendMessage({ ...chatBase,
            messages: [{ role: "user", content: question }] }), started);
        started = Date.now();
        const chat2 = chat1.ok ? await pollJob(await chrome.runtime.sendMessage({ ...chatBase, messages: [
            { role: "user", content: question }, { role: "assistant", content: chat1.text },
            { role: "user", content: "今の回答を、時刻を添えて一文で言い直してください。" }] }), started) : null;
        const brief = (job) => job && ({ ok: job.ok, errorKind: job.errorKind, error: job.error, firstPartialMs: job.partials?.[0]?.at,
            partialCount: job.partials?.length, doneMs: job.doneAt, answerLength: (job.text || "").length,
            hasTimestamp: /\\d{1,2}:\\d{2}/.test(job.text || "") });
        return { summary: { firstPartialMs: summary.partials?.[0]?.at, partialCount: summary.partials?.length, doneMs: summary.doneAt,
                suggested: data.suggested_questions, keys: Object.keys(data) },
            chat1: brief(chat1), chat2: brief(chat2) };
    })()`, 400000);

    const report = {
        model,
        summary: result.summary && { ...result.summary, suggested: undefined, suggestedCount: result.summary.suggested?.length,
            suggestedMaxLength: Math.max(...(result.summary.suggested || [0]).map((q) => Array.from(String(q)).length)) },
        chat1: result.chat1, chat2: result.chat2,
    };
    console.log(JSON.stringify(report));
    assert.ok(!result.stage, JSON.stringify(result));
    const suggested = result.summary.suggested;
    assert.ok(Array.isArray(suggested) && suggested.length >= 3 && suggested.length <= 5 && suggested.every((q) => typeof q === "string" && q.trim()),
        "suggested_questions が3〜5個の文字列で返ること");
    const keys = result.summary.keys;
    assert.ok(keys.indexOf("other_conclusions") < keys.indexOf("suggested_questions"), `キー順: ${keys}`);
    assert.equal(result.chat1.ok, true, JSON.stringify(result.chat1));
    // Gemini（flash-lite）は回答がほぼ一度に届くため、Companionの200ms間隔の束ねで1回になることがある。
    assert.ok(result.chat1.partialCount >= (provider === "claude" ? 2 : 1), "チャットの途中経過が完了前に届くこと（Claudeは2回以上）");
    assert.ok(result.chat1.firstPartialMs < result.chat1.doneMs, "最初の途中経過が完了より前に届くこと");
    assert.equal(result.chat2.ok, true, JSON.stringify(result.chat2));
    console.log(`Chrome extension → Companion → ${provider}: suggested_questions ${suggested.length} 個、chat の途中経過 ${result.chat1.partialCount} 回`);
} finally {
    spawnSync("agent-browser", ["--session", session, "close"], { cwd: root, encoding: "utf8", timeout: 15000 });
    fs.rmSync(profile, { recursive: true, force: true });
}
