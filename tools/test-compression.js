// background.js の圧縮率計算を Safari なしで回帰確認する。
// 製品コードを別ファイルへ複製せず、最小の browser API を mock して実物を読み込む。

"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

let messageListener = null;
const storage = {};
const context = {
    console,
    setTimeout,
    clearTimeout,
    browser: {
        storage: {
            local: {
                get: async (keys) => {
                    if (keys == null) return { ...storage };
                    const result = {};
                    for (const key of (typeof keys === "string" ? [keys] : keys)) {
                        if (key in storage) result[key] = storage[key];
                    }
                    return result;
                },
                set: async (values) => Object.assign(storage, values),
                remove: async () => {},
            },
        },
        runtime: {
            getURL: (resource) => `file://${path.join(__dirname, "../Shared (Extension)/Resources", resource)}`,
            onMessage: { addListener: (listener) => { messageListener = listener; } },
            sendNativeMessage: async (message) => message && message.type === "summarize"
                ? {
                    ok: true,
                    text: JSON.stringify({
                        summary: "概要",
                        key_points: [{ timestamp: "0:00", point: "重要な説明" }],
                        conclusion: "結論です。",
                        source_mode: "youtube-caption",
                    }),
                }
                : ({ ok: true }),
        },
    },
};

// background は既定のプロンプトと書式を prompts/default-summary.md から fetch する。
context.fetch = async (url) => {
    const file = decodeURI(String(url).replace(/^file:\/\//, ""));
    return { ok: fs.existsSync(file), status: fs.existsSync(file) ? 200 : 404, text: async () => fs.readFileSync(file, "utf8") };
};
vm.createContext(context);
const backgroundPath = path.join(__dirname, "../Shared (Extension)/Resources/background.js");
vm.runInContext(fs.readFileSync(backgroundPath, "utf8"), context);

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

async function main() {
    const short = context.summaryLengthPlan(`[0:00] ${"あ".repeat(2000)}`, 10);
    assert(short.sourceCharacters === 2000, "時刻タグを文字数から除外できていない");
    assert(short.targetCharacters === 300 && short.targetWasClamped,
        "短尺字幕の最低文字数が適用されていない");

    const long = context.summaryLengthPlan(`[0:00] ${"あ".repeat(50000)}`, 10);
    assert(long.targetCharacters === 5000, "10倍の目標文字数が字幕の1/10ではない");
    assert(long.minimumPoints === 16 && long.maximumPoints === 19,
        "重要ポイント数が目標文字数に連動していない");

    const capped = context.summaryLengthPlan("あ".repeat(250000), 10);
    assert(capped.targetCharacters === 20000 && capped.targetWasClamped,
        "長尺字幕の上限文字数が適用されていない");
    assert(context.normalizeCompressionRatio(1) === 2, "圧縮率下限が適用されていない");
    assert(context.normalizeCompressionRatio(200) === 100, "圧縮率上限が適用されていない");
    assert(context.normalizeCompressionRatio(5.5) === 6, "圧縮率が1倍刻みへ正規化されていない");
    assert(long.lowerCharacters === 4500 && long.upperCharacters === 5500,
        "文字数の必須範囲が目標値の±10%ではない");

    const template = await context.loadPromptTemplate();
    assert(template.prompt.startsWith("あなたは動画要約アシスタントです。"), "md のプロンプトを読めていない");
    assert(template.headings.summary === "概要" && template.headings.keyPoints === "ポイント" && template.headings.conclusion === "結語",
        `md の書式の見出しを読めていない: ${JSON.stringify(template.headings)}`);
    const prompt = context.buildPrompt({ customPrompt: "" }, "テスト動画", long, template);
    assert(prompt.includes(template.prompt) && prompt.includes(template.format), "md のプロンプトと書式が送る指示に入っていない");
    assert(prompt.includes('"title"') && prompt.includes('"other_conclusions"'), "新しい JSON 項目の指示がない");
    // v2.0.21 までの既定文が保存されていても、md の既定を使う。
    const legacy = fs.readFileSync(path.join(__dirname, "fixtures/legacy-default-prompt.txt"), "utf8").replace(/\n$/, "");
    assert(context.buildPrompt({ customPrompt: legacy }, "t", long, template).includes(template.prompt), "旧既定文を既定扱いにできていない");
    assert(context.buildPrompt({ customPrompt: "独自の指示" }, "t", long, template).includes("独自の指示"), "利用者のプロンプトが使われない");
    assert(prompt.includes("5000 文字") && prompt.includes("10 倍"),
        "生成プロンプトに圧縮率と目標文字数がない");
    assert(prompt.includes("最優先の必須条件") && prompt.includes("内部で調整"),
        "生成プロンプトの文字数制約が十分に強くない");

    const cfg = { aiProvider: "gemini", aiModel: "model", promptVersion: "v", language: "ja", customPrompt: "" };
    const request = { videoId: "abcdefghijk", title: "title" };
    const key10 = context.cacheKeyFor(request, cfg, "transcript", long, template);
    const key20 = context.cacheKeyFor(request, cfg, "transcript", { ...long, compressionRatio: 20 }, template);
    const keyFormat = context.cacheKeyFor(request, cfg, "transcript", long, { ...template, format: `${template.format}\n追加` });
    assert(key10 !== keyFormat, "md の書式を変えてもキャッシュが分かれない");
    assert(key10 !== key20, "圧縮率の異なる要約が同じキャッシュキーになっている");

    const outputLength = context.summaryCharacterCount(JSON.stringify({
        summary: "あ い",
        key_points: [{ title: "か", point: "うえ" }],
        conclusion: "お",
        other_conclusions: ["き"],
    }));
    assert(outputLength === 7, "JSONのキー名や空白を要約文字数に含めている");

    const defaults = await messageListener({ type: "getSettingsDefaults" });
    assert(defaults.defaultCompressionRatio === 5, "GUI 向けの既定圧縮率が不正");
    assert(defaults.defaultPrompt === template.prompt, "GUI 向けの既定プロンプトが md と一致しない");
    assert(defaults.summaryHeadings.keyPoints === "ポイント", "GUI 向けの見出しが md と一致しない");

    const response = await context.summarize({
        videoId: "abcdefghijk",
        url: "https://www.youtube.com/watch?v=abcdefghijk",
        title: "テスト動画",
        transcript: `[0:00] ${"あ".repeat(5000)}`,
        compressionRatio: 10,
    });
    assert(response.ok, "要約経路が成功していない");
    assert(response.compression.targetCharacters === 500,
        "実際の要約経路に圧縮率が反映されていない");
    assert(response.compression.actualSummaryCharacters > 0,
        "実際の要約文字数が記録されていない");

    // Native Messaging が返らない場合に inFlight が解放され、再試行できること。
    // 実際の待機上限は変えず、テスト内だけ期限を短縮する。
    const originalDeadline = context.withBackgroundDeadline;
    context.withBackgroundDeadline = (promise, ms, stage) => originalDeadline(promise, Math.min(ms, 30), stage);
    const originalNative = context.browser.runtime.sendNativeMessage;
    context.browser.runtime.sendNativeMessage = message => message.type === "summarize"
        ? new Promise(() => {}) : originalNative(message);
    const retryRequest = { videoId: "timeoutcase", transcript: "[0:00] 十分なテスト字幕です。", refresh: true };
    const timedOut = await context.summarize(retryRequest);
    assert(timedOut.errorKind === "timeout", "native無応答が期限切れにならない");
    context.browser.runtime.sendNativeMessage = originalNative;
    assert((await context.summarize(retryRequest)).ok, "期限切れのinFlightが残っている");

    const originalSet = context.browser.storage.local.set;
    context.browser.storage.local.set = values => Object.keys(values).some(key => key.startsWith("cache:"))
        ? new Promise(() => {}) : originalSet(values);
    assert((await context.summarize(retryRequest)).ok, "キャッシュ保存無応答で生成済み要約が失われる");
    context.browser.storage.local.set = originalSet;
    context.withBackgroundDeadline = originalDeadline;
    console.log("compression and summary timeout recovery: ok");
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
