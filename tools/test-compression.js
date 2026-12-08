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

    // ---- チャット（R-010）: md の解析、質問の候補の指示、会話の整形、ネイティブ要求 ----
    assert(template.chatPrompt.startsWith("あなたは、YouTube 動画についての質問に答えるアシスタントです。"), "md の「## チャット」を読めていない");
    assert(template.chatPrompt.includes("m:ss") && template.suggestionPrompt.includes("3〜5個"), "md のチャット・質問の候補の指示が読めていない");
    assert(!template.format.includes("チャット") && !template.format.includes("質問の候補"), "書式の範囲に新しい節が混ざっている");
    assert(prompt.includes(template.suggestionPrompt) && prompt.includes('"suggested_questions"'), "質問の候補の指示と JSON 項目がプロンプトにない");
    assert(prompt.indexOf('"other_conclusions"') < prompt.indexOf('"suggested_questions"') && prompt.indexOf('"suggested_questions"') < prompt.indexOf('"source_mode"'),
        "suggested_questions が other_conclusions と source_mode の間にない");
    assert(context.buildPrompt({ customPrompt: "独自の指示" }, "t", long, template).includes(template.suggestionPrompt), "独自プロンプトでも質問の候補を作らせる");
    const keySuggest = context.cacheKeyFor(request, cfg, "transcript", long, { ...template, suggestionPrompt: "別の指示" });
    assert(key10 !== keySuggest, "質問の候補の指示を変えてもキャッシュが分かれない");
    assert(key10.startsWith("cache:caption-v7|"), "キャッシュのスキーマ版が上がっていない");
    assert(context.parsePromptTemplate("## プロンプト\np\n## 書式\n### a\n### b\n### c\n## チャット\nc\n## 質問の候補\nq").suggestionPrompt === "q", "parsePromptTemplate が質問の候補を返さない");
    let missing = "";
    try { context.parsePromptTemplate("## プロンプト\np\n## 書式\n### a\n### b\n### c"); } catch (error) { missing = error.message; }
    assert(missing.includes("チャット"), "チャットの節が無い md を拒否しない");

    const normalized = context.normalizeChatMessages([
        { role: "assistant", content: "先頭の回答は捨てる" },
        { role: "system", content: "別の role は捨てる" },
        { role: "user", content: "  質問1  " },
        { role: "assistant", content: "" },
        { role: "assistant", content: "回答1" },
        { role: "user", content: "あ".repeat(5000) },
        null,
        { role: "user", content: 5 },
    ]);
    assert(normalized.length === 3 && normalized[0].content === "質問1", "会話の整形が不正");
    assert(Array.from(normalized[2].content).length === 4000, "1件の長さの上限が効いていない");
    const many = context.normalizeChatMessages(Array.from({ length: 30 }, (_, i) => ({ role: "user", content: `q${i}` })));
    assert(many.length === 20 && many[0].content === "q10" && many[19].content === "q29", "会話の件数の上限が効いていない");
    const system = context.buildChatSystem(template, "題名\"x", "要約本文");
    assert(system.startsWith(template.chatPrompt) && system.includes('"題名\\"x"') && system.includes("## この動画の要約（参考）\n要約本文"), "チャットのシステム指示の組み立てが不正");

    const nativeMessages = [];
    context.browser.runtime.sendNativeMessage = async (message) => {
        nativeMessages.push(message);
        if (message.type === "chat") return { ok: false, errorKind: "pending", streamId: message.streamId, text: "途中" };
        if (message.type === "summaryProgress") return { ok: true, text: "回答です 0:30", nativeBuild: "test" };
        return { ok: true, count: 0 };
    };
    const secretTranscript = "[0:00] 秘密の字幕本文XYZ";
    const secretQuestion = "秘密の質問本文QQQ";
    const progress = [];
    const chatResponse = await context.chat({
        videoId: "abcdefghijk",
        url: "https://www.youtube.com/watch?v=abcdefghijk",
        title: "テスト動画",
        summary: "要約です",
        transcript: secretTranscript,
        messages: [{ role: "user", content: secretQuestion }],
    }, (text) => progress.push(text));
    assert(chatResponse.ok && chatResponse.text === "回答です 0:30", "チャット応答が返らない");
    assert(progress.includes("途中"), "チャットの途中経過が渡らない");
    const sentChat = nativeMessages.find((message) => message.type === "chat");
    assert(sentChat && sentChat.stream === true && sentChat.messages.length === 1 && sentChat.transcript === secretTranscript
        && sentChat.system.includes("要約です"), "ネイティブへの chat 要求が不正");
    assert(sentChat.thinking === undefined, "gemini に思考の指定が付いている");
    await context.flushLogMirrorQueue();
    const logged = JSON.stringify(nativeMessages.filter((message) => message.type === "appendLogs"))
        + JSON.stringify(await context.browser.storage.local.get("youyaku:logs"));
    assert(logged.includes("chat-response") && logged.includes("firstTextMs"), "チャットのログがない");
    assert(!logged.includes("XYZ") && !logged.includes("QQQ"), "ログに字幕・質問の本文が入っている");
    const noQuestion = await context.chat({ videoId: "abcdefghijk", transcript: secretTranscript, messages: [{ role: "assistant", content: "x" }] }, () => {});
    assert(!noQuestion.ok && noQuestion.errorKind === "invalid-request", "質問が無い要求を拒否しない");
    // ジョブ経由（content.js の問い合わせ方式）でも同じ結果になる。
    const job = await messageListener({ type: "chat", videoId: "abcdefghijk", transcript: secretTranscript, messages: [{ role: "user", content: secretQuestion }] });
    assert(job.errorKind === "pending" && /^chat:/.test(job.jobId), "chat ジョブが作られない");
    let done = null;
    for (let i = 0; i < 50 && !done; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const polled = await messageListener({ type: "getSummaryJob", jobId: job.jobId });
        if (polled.errorKind !== "pending") done = polled;
    }
    assert(done && done.ok && done.text === "回答です 0:30", "chat ジョブの完了結果が取れない");
    context.browser.runtime.sendNativeMessage = async (message) => message && message.type === "summarize"
        ? { ok: true, text: JSON.stringify({ summary: "概要", key_points: [{ timestamp: "0:00", point: "重要な説明" }], conclusion: "結論です。", source_mode: "youtube-caption" }) }
        : ({ ok: true });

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
