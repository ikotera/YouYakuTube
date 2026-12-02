// 動画固定（上下分割）中にライブ配信のチャットを開いても、チャットとコメント・要約の
// 領域が重ならないことを実YouTubeページで確かめる（R-004）。ネイティブ通信はモック。
// 実ページと配信中のライブに依存するため、既定の試験には含めない。
// 実行: node tools/test-live-chat-layout.js [ライブ配信のURL]
//   URLを省略すると、YouTubeの検索結果からライブ配信を1件選ぶ。
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const resources = path.join(__dirname, "..", "Shared (Extension)", "Resources");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "youyakutube-live-chat-"));
const session = `youyakutube-live-chat-${process.pid}`;

function run(args, timeout = 60000) {
    const result = spawnSync("agent-browser", ["--session", session, ...args], { encoding: "utf8", timeout });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
}

function evaluate(script) {
    const parsed = JSON.parse(run(["eval", "--json", script]));
    assert.equal(parsed.success, true, parsed.error);
    return parsed.data.result;
}

const RECTS = `(() => {
    const r = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width }; };
    const flexy = document.querySelector('ytd-watch-flexy');
    return { split: document.documentElement.classList.contains('youyaku-split-view'),
        expanded: flexy.hasAttribute('live-chat-present-and-expanded'),
        host: r('.youyaku-fixed-player-host'), columns: r('ytd-watch-flexy #columns'), primary: r('ytd-watch-flexy #primary'),
        chat: r('ytd-live-chat-frame#chat'), innerWidth };
})()`;

try {
    for (const file of ["content.js", "background.js"]) fs.copyFileSync(path.join(resources, file), path.join(dir, file));
    fs.cpSync(path.join(resources, "images"), path.join(dir, "images"), { recursive: true });
    fs.writeFileSync(path.join(dir, "alias.js"), "globalThis.browser = chrome;");
    fs.writeFileSync(path.join(dir, "runner.js"), `globalThis.browser = {storage:chrome.storage,scripting:chrome.scripting,runtime:{id:chrome.runtime.id,onMessage:chrome.runtime.onMessage,sendNativeMessage:async()=>({ok:true})}};
chrome.storage.local.set({autoSummarizeOnWatchOpen:false,pauseOnWatchOpen:false,splitPlayerView:true});
importScripts('background.js');`);
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({
        manifest_version: 3, name: "YouYakuTube live chat fixture", version: "1.0", background: { service_worker: "runner.js" },
        permissions: ["storage", "scripting"], host_permissions: ["https://www.youtube.com/*"],
        content_scripts: [{ matches: ["https://www.youtube.com/*"], js: ["alias.js", "content.js"], run_at: "document_start" }],
        web_accessible_resources: [{ resources: ["images/*"], matches: ["https://www.youtube.com/*"] }],
    }));

    let url = process.argv[2];
    run(["--extension", dir, "open", url || "https://www.youtube.com/results?search_query=live+news&sp=EgJAAQ%253D%253D"], 90000);
    if (!url) {
        run(["wait", "--fn", "document.querySelectorAll('a[href*=\"/watch?v=\"]').length > 3"], 60000);
        url = evaluate("[...document.querySelectorAll('a[href*=\"/watch?v=\"]')].map(a => a.href).find(h => /watch\\?v=/.test(h))");
        run(["open", url], 90000);
    }
    run(["set", "viewport", "1400", "1200"]);
    run(["wait", "--fn", "!!document.querySelector('#youyaku-watch-toolbar') && !!document.querySelector('ytd-live-chat-frame#chat')"], 60000);
    run(["wait", "--fn", "document.documentElement.classList.contains('youyaku-split-view') && document.querySelector('ytd-watch-flexy').hasAttribute('live-chat-present-and-expanded')"], 30000);
    run(["eval", "new Promise(resolve => setTimeout(resolve, 2000))"]);

    const open = evaluate(RECTS);
    console.log(`chat open: ${JSON.stringify(open)}`);
    assert.ok(open.chat && open.chat.width > 0, "チャットが表示されていること");
    assert.ok(open.chat.top >= open.host.bottom - 1, "チャットが動画の下から始まること");
    assert.ok(open.primary.right <= open.chat.left + 1, "コメント・要約の本文がチャットの左で終わること");
    assert.ok(open.columns.right <= open.innerWidth + 1, "コメント・要約の領域が画面外へはみ出さないこと");
    // Safariではスクロールする祖先（#columns）の外にある固定要素が切り取られて空白になるため、
    // チャットの範囲が #columns の箱の内側に収まっていること（v2.0.18の不具合の回帰防止）。
    assert.ok(open.columns.left <= open.chat.left + 1 && open.columns.right >= open.chat.right - 1 &&
        open.columns.top <= open.chat.top + 1, "チャットが #columns の箱の内側にあること");

    const closed = evaluate(`(() => { const frame = document.querySelector('ytd-live-chat-frame#chat iframe');
        const button = frame?.contentDocument?.querySelector('#close-button button, button[aria-label*="Close"], button[aria-label*="閉じる"]');
        if (!button) return 'no-close-button'; button.click(); return 'clicked'; })()`);
    if (closed === "clicked") {
        run(["wait", "--fn", "!document.querySelector('ytd-watch-flexy').hasAttribute('live-chat-present-and-expanded')"], 15000);
        run(["eval", "new Promise(resolve => setTimeout(resolve, 1500))"]);
        const after = evaluate(RECTS);
        console.log(`chat closed: ${JSON.stringify(after)}`);
        assert.ok(Math.abs(after.columns.width - after.innerWidth) <= 1, "チャットを閉じたら全幅へ戻ること");
    } else {
        console.log("skip: チャットの閉じるボタンが見つからないため、閉じた後の確認を省略");
    }
    console.log(`live chat layout with pinned video: verified (${url})`);
} finally {
    spawnSync("agent-browser", ["--session", session, "close"], { encoding: "utf8", timeout: 15000 });
    fs.rmSync(dir, { recursive: true, force: true });
}
