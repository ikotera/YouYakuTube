// 要約パネルの描画が prompts/default-summary.md の書式どおりかを確かめる（R-009）。
// content.js の実物を読み込み、描画関数だけを呼ぶ。ブラウザーは使わない。
"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const resources = path.join(__dirname, "../Shared (Extension)/Resources");
const source = fs.readFileSync(path.join(resources, "content.js"), "utf8");
const pick = (name) => {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    let depth = 0;
    for (let i = source.indexOf("{", start); i < source.length; i++) {
        if (source[i] === "{") depth++;
        else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
    }
    throw new Error(name);
};
const headingsStart = source.indexOf("let summaryHeadings =");
const headingsLine = source.slice(headingsStart, source.indexOf("\n", headingsStart));
const constLine = (name) => {
    const start = source.indexOf(`const ${name} =`);
    assert.ok(start >= 0, name);
    return source.slice(start, source.indexOf("\n", start));
};
const context = {
    debugModeEnabled: () => false,
    canonicalWatchUrl: (id) => `https://www.youtube.com/watch?v=${id}`,
    transcriptTimestampSeconds: (value) => {
        const parts = String(value).split(":").map(Number);
        return parts.reduce((total, part) => total * 60 + part, 0);
    },
};
vm.createContext(context);
vm.runInContext([headingsLine, ...["escapeHtml", "normalizedOtherConclusions", "normalizedKeyPoints",
    "renderSummaryHtml", "summaryPlainText", "normalizedSuggestedQuestions", "renderSuggestedQuestionsHtml",
    "chatInlineHtml", "renderChatAnswerHtml"].map(pick), constLine("CHAT_MAX_SUGGESTIONS"), constLine("CHAT_TIMESTAMP_PATTERN")].join("\n") +
    "\nthis.setHeadings = (value) => { summaryHeadings = value; };", context);

// background が md から取り出す見出しを使う（parsePromptTemplate は test-compression.js で確認済み）。
const md = fs.readFileSync(path.join(resources, "prompts/default-summary.md"), "utf8");
const format = md.split(/^## 書式$/m)[1];
const headings = [...format.matchAll(/^###\s+(.+?)\s*$/gm)].map((match) => match[1]);
context.setHeadings({ summary: headings[0], keyPoints: headings[1], conclusion: headings[2] });

const data = {
    summary: "動画の概要。",
    key_points: [{ timestamp: "0:30", title: "所有者は一人", point: "説明文<b>。" }],
    conclusion: "動画の答え。",
    other_conclusions: ["他のテーマの結論。"],
};
const html = context.renderSummaryHtml(data, "abcdefghijk");
assert.match(html, /<h4>概要<\/h4><p>動画の概要。<\/p>/);
assert.match(html, /<h4>ポイント<\/h4><ul><li><a class="youyaku-timestamp"[^>]*data-seconds="30">0:30<\/a> <strong class="youyaku-point-title">所有者は一人<\/strong>：説明文&lt;b&gt;。<\/li><\/ul>/);
assert.match(html, /<h4>結語<\/h4><p><strong>動画の答え。<\/strong><\/p><ul class="youyaku-other-conclusions"><li>他のテーマの結論。<\/li><\/ul>/);
assert.equal(context.summaryPlainText(data, ""),
    "概要\n動画の概要。\n\nポイント\n・0:30 所有者は一人：説明文<b>。\n\n結語\n動画の答え。\n・他のテーマの結論。");
// 旧キャッシュ（title・other_conclusions なし）も表示できる。
const old = context.renderSummaryHtml({ summary: "s", key_points: [{ timestamp: "0:00", point: "p" }], conclusion: "c" }, "abcdefghijk");
assert.doesNotMatch(old, /youyaku-point-title|youyaku-other-conclusions/);
assert.match(old, /<h4>結語<\/h4><p><strong>c<\/strong><\/p>/);
console.log("summary format from prompts/default-summary.md: ok");

// ---- 質問の候補とチャット回答の表示（R-010）。文字は必ずエスケープする ----
const questions = context.normalizedSuggestedQuestions({
    suggested_questions: [" 所有権とは何ですか？ ", "", 5, "<img src=x onerror=alert(1)>と\"引用\"は？", "3", "4", "5", "6番目は捨てる"],
});
assert.equal(questions.length, 5, "候補は最大5個");
assert.equal(questions[0], "所有権とは何ですか？");
assert.equal(JSON.stringify(context.normalizedSuggestedQuestions({})), "[]");
assert.equal(JSON.stringify(context.normalizedSuggestedQuestions({ suggested_questions: "文字列" })), "[]", "旧キャッシュ（候補なし）は空");
assert.equal(context.renderSuggestedQuestionsHtml([]), "", "候補が無ければボタンを出さない");
const chips = context.renderSuggestedQuestionsHtml(questions);
assert.doesNotMatch(chips, /<img/, "候補の HTML がエスケープされていない");
assert.match(chips, /data-question="&lt;img src=x onerror=alert\(1\)&gt;と&quot;引用&quot;は？"/);
assert.equal((chips.match(/<button type="button" class="youyaku-chat-chip"/g) || []).length, 5);

const answer = context.renderChatAnswerHtml(
    "**結論**は3:45で述べています。<script>alert(1)</script>\n2行目は[1:02:03]と&amp;\n\n- 項目A（0:30）\n- 項目B\n\n1. 手順1\n2. 手順2\n・中黒の項目\n# 見出し\n99:99と1:75は時刻ではない",
    "abcdefghijk");
assert.doesNotMatch(answer, /<script|<\/script/, "回答の HTML がエスケープされていない");
assert.match(answer, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
assert.match(answer, /<p><strong>結論<\/strong>は<a class="youyaku-timestamp" href="https:\/\/www\.youtube\.com\/watch\?v=abcdefghijk&amp;t=225s" data-video-id="abcdefghijk" data-seconds="225">3:45<\/a>で述べています。.*<br>2行目は\[<a [^>]*data-seconds="3723">1:02:03<\/a>\]と&amp;amp;<\/p>/);
assert.match(answer, /<ul><li>項目A（<a [^>]*data-seconds="30">0:30<\/a>）<\/li><li>項目B<\/li><\/ul>/);
assert.match(answer, /<ol><li>手順1<\/li><li>手順2<\/li><\/ol><ul><li>中黒の項目<\/li><\/ul>/);
assert.match(answer, /<p><strong>見出し<\/strong><\/p>/);
assert.doesNotMatch(answer, /data-seconds="(?:5999|\d+)">(?:99:99|1:75)</, "不正な時刻をリンクにしている");
assert.equal(context.renderChatAnswerHtml("", "abcdefghijk"), "");
console.log("suggested questions and chat answer rendering: ok");
