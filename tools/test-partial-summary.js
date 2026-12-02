// content.js の parsePartialSummaryJson を取り出し、完成した要約JSONの
// あらゆる途中の長さで、例外を出さず・表示内容が後退しないかを確かめる。
// 実行: node tools/test-partial-summary.js
"use strict";
const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "..", "Shared (Extension)", "Resources", "content.js"), "utf8");
// 関数本体に { や " を含む文字列があるため、括弧を数えず前後の目印で切り出す。
const start = source.indexOf("function parsePartialSummaryJson(");
const end = source.indexOf("// 生成途中の要約を、完成時と同じ書式で表示する");
assert.ok(start > 0 && end > start);
const ctx = vm.createContext({});
vm.runInContext(source.slice(start, end), ctx);
const parse = vm.runInContext("parsePartialSummaryJson", ctx);

const full = JSON.stringify({
    summary: "概要の文。\"引用\"や\\記号、改行\nも含む。",
    key_points: [
        { timestamp: "0:08", point: "最初のポイント。" },
        { timestamp: "1:23", point: "二つ目のポイント。\u00e9" },
    ],
    conclusion: "結語の一文。",
    source_mode: "youtube-caption",
});
let parsedCount = 0;
let previousSummary = "";
let previousPoints = 0;
for (let n = 1; n <= full.length; n++) {
    const data = parse(full.slice(0, n));
    if (!data) continue;
    parsedCount++;
    const summary = typeof data.summary === "string" ? data.summary : "";
    assert.ok(summary.length >= previousSummary.length || summary === "", `summary shrank at ${n}`);
    if (summary) previousSummary = summary;
    const points = Array.isArray(data.key_points) ? data.key_points.length : 0;
    assert.ok(points >= previousPoints, `points shrank at ${n}`);
    previousPoints = points;
}
assert.equal(JSON.stringify(parse(full)), JSON.stringify(JSON.parse(full)));
console.log(`partial JSON: ${parsedCount}/${full.length} prefixes readable, final equals full parse`);
