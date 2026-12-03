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
    "renderSummaryHtml", "summaryPlainText"].map(pick)].join("\n") +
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
