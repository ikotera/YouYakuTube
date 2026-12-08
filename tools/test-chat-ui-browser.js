// 要約後のチャット欄（候補ボタン・自由入力・回答の途中表示・時刻リンク・明暗）を、実 YouTube ページ上の
// 実 content.js で確かめる。ネイティブ通信（AI）だけをモックに差し替えるため、API は使わない。
// 実行: node tools/test-chat-ui-browser.js
// 環境変数: YOUYAKU_SHOT_DIR（スクリーンショットの保存先。省略時は一時フォルダ）
// 注意: 実 YouTube（未ログイン）に依存する。要約の字幕取得は通らず、showPanel を直接呼ぶ入口で試す。
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.join(__dirname, "..");
const resources = path.join(root, "Shared (Extension)", "Resources");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "youyaku-chat-ui-"));
const shots = process.env.YOUYAKU_SHOT_DIR || directory;
fs.mkdirSync(shots, { recursive: true });
const session = `youyaku-chat-ui-${process.pid}`;

function run(args, timeout = 60000) {
    const result = spawnSync("agent-browser", ["--session", session, ...args], { cwd: root, encoding: "utf8", timeout });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
}
function evaluate(script) {
    const parsed = JSON.parse(run(["eval", "--json", script]));
    assert.equal(parsed.success, true, parsed.error);
    return parsed.data.result;
}
const waitFor = (expression, label) => {
    try { run(["wait", "--fn", expression], 30000); } catch (error) {
        let state = "";
        try { state = evaluate("(document.querySelector('#youyaku-panel .youyaku-chat-log') || {}).innerHTML + ' ## input=' + JSON.stringify((document.querySelector('#youyaku-panel .youyaku-chat-input') || {}).value) + ' active=' + document.activeElement.className"); } catch (_) { /* 診断のみ */ }
        throw new Error(`待機失敗: ${label}\n${String(error).slice(0, 300)}\nチャット欄: ${String(state).slice(-700)}`);
    }
};
// 入力欄を画面の中央へ出してフォーカスする（YouTube の固定ヘッダーに隠れた位置をクリックしないため）。
const focusInput = () => evaluate("(() => { const t = document.querySelector('#youyaku-panel .youyaku-chat-input'); t.scrollIntoView({ block: 'center' }); t.focus(); return document.activeElement === t; })()");
const bubbles = `[...document.querySelectorAll('#youyaku-panel .youyaku-chat-msg')]`;

try {
    for (const file of ["content.js", "background.js"]) fs.copyFileSync(path.join(resources, file), path.join(directory, file));
    fs.cpSync(path.join(resources, "images"), path.join(directory, "images"), { recursive: true });
    fs.cpSync(path.join(resources, "prompts"), path.join(directory, "prompts"), { recursive: true });
    const content = fs.readFileSync(path.join(resources, "content.js"), "utf8").replace("autoSummarizeOnWatchOpen: true", "autoSummarizeOnWatchOpen: false");
    fs.writeFileSync(path.join(directory, "content.js"), content + `
document.addEventListener('youyaku-test-panel', () => showPanel({ ok: true, text: JSON.stringify({
    summary: 'これはチャット欄の表示確認用サンプルです。実際の動画内容の要約ではありません。',
    key_points: [{ timestamp: '0:30', title: '確認用', point: 'ポイントの説明文。' }],
    conclusion: '確認用の結語。', other_conclusions: [],
    suggested_questions: ['この動画の結論を一言で言うと？', '<b>危険な</b>HTMLを含む質問は？', '例として挙げられたものは？', '次に何を学ぶと良い？'],
    source_mode: 'youtube-caption' }) },
    { videoId: currentWatchVideoId(), button: document.getElementById(WATCH_BUTTON_ID), transcript: '[0:00] 表示確認用字幕', title: '確認用' }));
document.addEventListener('youyaku-test-loading', () => showPanelLoading({ videoId: currentWatchVideoId(), button: document.getElementById(WATCH_BUTTON_ID) }, '要約作成中'));
document.addEventListener('youyaku-test-chatstate', () => { document.documentElement.dataset.chatState = String(chatState); });
document.addEventListener('youyaku-test-old-panel', () => showPanel({ ok: true, text: JSON.stringify({ summary: '旧キャッシュ（候補なし）', key_points: [], conclusion: 'c' }) },
    { videoId: currentWatchVideoId(), button: document.getElementById(WATCH_BUTTON_ID), transcript: '[0:00] 表示確認用字幕', title: '確認用' }));
`);
    fs.writeFileSync(path.join(directory, "alias.js"), "globalThis.browser = chrome;");
    // ネイティブ通信のモック: chat は「処理中」を返し、summaryProgress で本文を3段階に分けて返す。
    fs.writeFileSync(path.join(directory, "runner.js"), `
let polls = 0; let lastAnswer = ""; let failNext = false;
globalThis.browser = { storage: chrome.storage, scripting: chrome.scripting, runtime: { id: chrome.runtime.id, onMessage: chrome.runtime.onMessage, getURL: chrome.runtime.getURL,
sendNativeMessage: async (...args) => {
    const request = args.at(-1);
    if (request.type === 'chat') {
        polls = 0;
        const last = request.messages.at(-1).content;
        if (last.includes('エラーにして')) { failNext = true; return { ok: false, errorKind: 'pending', streamId: 's' + Date.now(), text: '' }; }
        lastAnswer = '**結論**: 質問「' + last + '」への答えです（履歴' + request.messages.length + '件、字幕' + request.transcript.length + '文字）。\\n- 1:23 で説明されています\\n- 詳細は 0:45\\n<img src=x onerror="window.__xss=1"> と &amp; の確認。';
        return { ok: false, errorKind: 'pending', streamId: 's' + Date.now(), text: '' };
    }
    if (request.type === 'summaryProgress') {
        polls++;
        if (failNext) return polls < 2 ? { ok: false, errorKind: 'pending', streamId: request.streamId, text: '' } : (failNext = false, { ok: false, errorKind: 'rate-limit', error: 'slow down', provider: 'claude' });
        if (polls <= 3) return { ok: false, errorKind: 'pending', streamId: request.streamId, text: lastAnswer.slice(0, Math.ceil(lastAnswer.length * polls / 4)) };
        return { ok: true, text: lastAnswer, provider: 'claude' };
    }
    return { ok: true };
} } };
chrome.storage.local.set({ autoSummarizeOnWatchOpen: false, pauseOnWatchOpen: false });
importScripts('background.js');`);
    fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify({
        manifest_version: 3, name: "YouYakuTube chat UI fixture", version: JSON.parse(fs.readFileSync(path.join(resources, "manifest.json"), "utf8")).version,
        background: { service_worker: "runner.js" }, permissions: ["storage", "scripting"], host_permissions: ["https://www.youtube.com/*"],
        content_scripts: [{ matches: ["https://www.youtube.com/*"], js: ["alias.js", "content.js"], run_at: "document_start" }],
        web_accessible_resources: [{ resources: ["images/*"], matches: ["https://www.youtube.com/*"] }],
    }));

    run(["--extension", directory, "open", "https://www.youtube.com/watch?v=Qh6jg3FymXY"], 90000);
    run(["set", "viewport", "1200", "1000"]);
    waitFor("!!document.querySelector('#youyaku-watch-button') && !!document.querySelector('ytd-watch-metadata')", "ウォッチページとボタン");
    evaluate("document.querySelector('#movie_player video')?.pause(), 1");

    // 旧キャッシュ（候補なし）: チャット欄は出し、候補ボタンだけ出さない。
    evaluate("document.dispatchEvent(new Event('youyaku-test-old-panel')), 1");
    waitFor("!!document.querySelector('#youyaku-panel .youyaku-chat')", "旧キャッシュのチャット欄");
    assert.equal(evaluate("document.querySelectorAll('#youyaku-panel .youyaku-chat-chip').length"), 0, "候補なしならボタンを出さない");
    assert.equal(evaluate("!!document.querySelector('#youyaku-panel .youyaku-chat-input')"), true);

    // 要約の途中表示（生成中）ではチャット欄を出さない。
    evaluate("document.dispatchEvent(new Event('youyaku-test-loading')), 1");
    assert.equal(evaluate("document.querySelectorAll('#youyaku-panel .youyaku-chat').length"), 0, "生成中はチャット欄を出さない");

    evaluate("document.dispatchEvent(new Event('youyaku-test-panel')), 1");
    waitFor("document.querySelectorAll('#youyaku-panel .youyaku-chat-chip').length === 4", "質問の候補ボタン4個");
    // 候補の HTML はエスケープされ、タグにならない。
    assert.equal(evaluate("document.querySelectorAll('#youyaku-panel .youyaku-chat-chip b').length"), 0, "候補の HTML が解釈されている");
    run(["scrollintoview", "#youyaku-panel .youyaku-chat"]);
    run(["screenshot", path.join(shots, "chat-1-suggestions-light.png")]);

    // 候補を押すと、その質問がすぐ送られる。回答中は送信とボタンが無効。
    run(["click", "#youyaku-panel .youyaku-chat-chip"]);
    waitFor("document.querySelectorAll('#youyaku-panel .youyaku-chat-msg').length === 2", "質問と回答の吹き出し");
    const busy = evaluate(`(() => ({ send: document.querySelector('#youyaku-panel .youyaku-chat-send').disabled,
        chips: [...document.querySelectorAll('#youyaku-panel .youyaku-chat-chip')].every((c) => c.disabled),
        pending: !!document.querySelector('#youyaku-panel .youyaku-chat-msg.is-pending'), user: ${bubbles}[0].textContent }))()`);
    assert.deepEqual(busy, { send: true, chips: true, pending: true, user: "この動画の結論を一言で言うと？" }, JSON.stringify(busy));
    // 途中経過が先に表示される（完了前に本文の一部がある）。
    waitFor(`(() => { const m = ${bubbles}[1]; return m && m.classList.contains('is-pending') && m.textContent.length > 8; })()`, "回答の途中表示");
    run(["screenshot", path.join(shots, "chat-2-streaming-light.png")]);
    waitFor(`(() => { const m = ${bubbles}[1]; return m && !m.classList.contains('is-pending') && m.querySelector('a.youyaku-timestamp'); })()`, "回答の完了");
    const answer = evaluate(`(() => { const m = ${bubbles}[1]; return { html: m.innerHTML, links: [...m.querySelectorAll('a.youyaku-timestamp')].map((a) => [a.textContent, a.dataset.seconds]),
        img: m.querySelectorAll('img').length, xss: window.__xss === 1, strong: m.querySelectorAll('strong').length, li: m.querySelectorAll('li').length,
        send: document.querySelector('#youyaku-panel .youyaku-chat-send').disabled }; })()`);
    assert.equal(answer.img, 0, "回答中の HTML がタグとして解釈されている");
    assert.equal(answer.xss, false);
    assert.deepEqual(answer.links, [["1:23", "83"], ["0:45", "45"]], JSON.stringify(answer.links));
    assert.ok(answer.strong >= 1 && answer.li === 2, JSON.stringify(answer));
    assert.match(answer.html, /&lt;img src=x onerror=/);
    assert.equal(answer.send, false, "回答の完了後は送信できる");

    // 自由入力: Shift+Enter で改行、Enter で送信。入力欄は空に戻る。
    focusInput();
    run(["keyboard", "type", "2つ目の質問"]);
    run(["press", "Shift+Enter"]);
    run(["keyboard", "type", "続きの行"]);
    assert.equal(evaluate("document.querySelector('#youyaku-panel .youyaku-chat-input').value"), "2つ目の質問\n続きの行", "Shift+Enter で改行されない");
    assert.equal(evaluate(`${bubbles}.length`), 2, "Shift+Enter で送信されている");
    // IME 変換中の Enter は送らない（isComposing / keyCode 229）。
    assert.equal(evaluate(`(() => { const t = document.querySelector('#youyaku-panel .youyaku-chat-input');
        t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
        t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }));
        return ${bubbles}.length; })()`), 2, "IME 変換中の Enter で送信された");
    run(["press", "Enter"]);
    waitFor("document.querySelectorAll('#youyaku-panel .youyaku-chat-msg').length === 4", "2つ目の質問の送信");
    assert.equal(evaluate("document.querySelector('#youyaku-panel .youyaku-chat-input').value"), "", "送信後に入力欄が空にならない");
    waitFor(`(() => { const m = ${bubbles}[3]; return m && !m.classList.contains('is-pending') && m.querySelector('a.youyaku-timestamp'); })()`, "2つ目の回答の完了");
    const second = evaluate(`({ user: ${bubbles}[2].textContent, answer: ${bubbles}[3].textContent })`);
    assert.equal(second.user, "2つ目の質問\n続きの行");
    assert.match(second.answer, /履歴3件/, "会話の履歴（質問・回答・質問）が送られていない");
    assert.match(second.answer, /字幕\d+文字/);

    // エラー: 吹き出しに理由を出し、次の質問の文脈に含めない。
    focusInput();
    run(["keyboard", "type", "エラーにして"]);
    run(["press", "Enter"]);
    waitFor(`(() => { const m = ${bubbles}[5]; return m && m.classList.contains('is-error'); })()`, "エラーの表示");
    assert.match(evaluate(`${bubbles}[5].textContent`), /レート制限/);
    focusInput();
    run(["keyboard", "type", "エラーの後の質問"]);
    run(["press", "Enter"]);
    waitFor(`(() => { const m = ${bubbles}[7]; return m && !m.classList.contains('is-pending') && !m.classList.contains('is-error'); })()`, "エラー後の回答");
    assert.match(evaluate(`${bubbles}[7].textContent`), /履歴5件/, "エラーになった組が文脈に残っている");

    // 時刻リンクは動画の位置へ飛ぶ（headless では再生できないことがあるため、リンクの存在と currentTime の変化を見る）。
    const seek = evaluate(`(() => { const v = document.querySelector('video'); const before = v ? v.currentTime : null;
        document.querySelector('#youyaku-panel .youyaku-chat-msg a.youyaku-timestamp[data-seconds="83"]').click();
        return { before, hasVideo: !!v, after: v ? v.currentTime : null }; })()`);
    console.log("時刻リンク:", JSON.stringify(seek));
    evaluate("document.querySelector('#movie_player video')?.pause(), 1");

    run(["scrollintoview", "#youyaku-panel .youyaku-chat-form"]);
    run(["screenshot", path.join(shots, "chat-3-conversation-light.png")]);
    // YouTube の暗いテーマ（html[dark]）。
    evaluate("document.documentElement.setAttribute('dark', ''), 1");
    run(["scrollintoview", "#youyaku-panel .youyaku-chat"]);
    run(["screenshot", path.join(shots, "chat-4-conversation-dark.png")]);
    // 動画が変わったら会話を消す（保存しない）。
    evaluate("window.dispatchEvent(new Event('yt-navigate-start')), 1");
    evaluate("document.dispatchEvent(new Event('youyaku-test-chatstate')), 1");
    assert.equal(evaluate("document.documentElement.dataset.chatState"), "null", "別の動画へ移っても会話が残っている");
    console.log(`Chrome（実 YouTube・モック AI）のチャット欄: 候補・送信・途中表示・時刻リンク・エスケープ・IME・エラー・明暗を確認。画像: ${shots}`);
} finally {
    spawnSync("agent-browser", ["--session", session, "close"], { cwd: root, encoding: "utf8", timeout: 15000 });
}
