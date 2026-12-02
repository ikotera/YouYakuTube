// 「文字の表示（すべてのWebページ）」（R-003）の試験。
// 1. font.js の CSS 組み立て（入力の無害化・サイズの範囲・除外サイト）を Node 上で確かめる。
// 2. 実Chromeに font.js だけの拡張を読み込み、外部サイト（example.com）で
//    指定フォント・サイズの適用、アイコン・コードの除外、設定変更の即時反映、除外サイトを確かめる。
// 実行: node tools/test-font-override.js（2. は agent-browser とネットワークが必要。
//       UNIT_ONLY=1 で 1. だけ）
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");

const source = fs.readFileSync(path.join(__dirname, "..", "Shared (Extension)", "Resources", "font.js"), "utf8");

function unitTests() {
    const context = vm.createContext({
        browser: { storage: { local: { get: async () => ({}) }, onChanged: { addListener() {} } } },
        document: { addEventListener() {}, getElementById: () => null },
        location: { hostname: "news.example.com" },
    });
    vm.runInContext(source, context);
    const api = vm.runInContext("globalThis.__youyakuFontOverride", context);

    assert.equal(api.familyCss("Hiragino Sans, sans-serif"), "\"Hiragino Sans\", sans-serif");
    assert.equal(api.familyCss("'Yu Gothic', YuGothic"), "\"Yu Gothic\", \"YuGothic\"");
    // 宣言を抜け出す入力は捨てる。
    assert.equal(api.familyCss("x; } body { display:none"), "");
    assert.equal(api.familyCss("Evil\"Font, serif"), "serif");
    assert.equal(api.sizeCss(18), "18px");
    assert.equal(api.sizeCss(0), "");
    assert.equal(api.sizeCss(200), "");
    assert.equal(api.siteExcluded("example.com", "news.example.com"), true);
    assert.equal(api.siteExcluded("https://github.com/foo\n*.wikipedia.org", "ja.wikipedia.org"), true);
    assert.equal(api.siteExcluded("example.com", "notexample.com"), false);

    assert.equal(api.strokeCss(0.3), "0.3px");
    assert.equal(api.strokeCss(0), "");
    assert.equal(api.strokeCss(2), "");
    const strokeOnly = api.buildCss({ fontOverrideEnabled: true, fontOverrideTextStroke: 0.5 });
    assert.match(strokeOnly, /-webkit-text-stroke: 0\.5px !important;/);
    assert.doesNotMatch(strokeOnly, /font-family/);
    // Safari（同梱フォントのURLがある）では FOT-Budo Std に @font-face を付け、それ以外には付けない。
    const getUrl = (p) => `safari-web-extension://id/${p}`;
    const budo = api.buildCss({ fontOverrideEnabled: true, fontOverrideFamily: "FOT-Budo Std W12, Menlo" }, getUrl);
    assert.match(budo, /^@font-face \{ font-family: "FOT-Budo Std W12"; src: url\("safari-web-extension:\/\/id\/fonts\/FOT-BudoStd-L-W12\.otf"\), local\("FOT-Budo Std W12"\); \}/);
    assert.equal((budo.match(/@font-face/g) || []).length, 1);
    assert.doesNotMatch(api.buildCss({ fontOverrideEnabled: true, fontOverrideFamily: "FOT-Budo Std" }), /@font-face/);
    const css = api.buildCss({ fontOverrideEnabled: true, fontOverrideFamily: "Courier New", fontOverrideSize: 20 });
    assert.match(css, /^\*:not\(.*\[class\*="icon"\].*\) \{ font-family: "Courier New" !important; font-size: 20px !important; \}$/);
    assert.equal(api.buildCss({ fontOverrideEnabled: false, fontOverrideFamily: "Courier New" }), "");
    assert.equal(api.buildCss({ fontOverrideEnabled: true, fontOverrideFamily: "Courier New", fontOverrideExcludedSites: "example.com" }), "");
    console.log("font override CSS builder: ok");
}

function browserTest() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "youyakutube-font-"));
    const session = `youyakutube-font-${process.pid}`;
    const run = (args, timeout = 60000) => {
        const result = spawnSync("agent-browser", ["--session", session, ...args], { encoding: "utf8", timeout });
        if (result.error) throw result.error;
        assert.equal(result.status, 0, result.stderr || result.stdout);
        return result.stdout.trim();
    };
    const evaluate = (script) => {
        const parsed = JSON.parse(run(["eval", "--json", script]));
        assert.equal(parsed.success, true, parsed.error);
        return parsed.data.result;
    };
    try {
        fs.writeFileSync(path.join(dir, "font.js"), source);
        // 設定の書き換えは拡張のページから行う。最初は有効・Courier New・20px。
        fs.writeFileSync(path.join(dir, "bg.js"), `chrome.storage.local.set({ fontOverrideEnabled: true,
            fontOverrideFamily: "Courier New, monospace", fontOverrideSize: 20, fontOverrideTextStroke: 0.4,
            fontOverrideExcludedSites: "" });`);
        fs.writeFileSync(path.join(dir, "options.html"), "<!doctype html><title>options</title>");
        fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({
            manifest_version: 3, name: "font override fixture", version: "1.0",
            background: { service_worker: "bg.js" }, permissions: ["storage"],
            content_scripts: [{ matches: ["<all_urls>"], js: ["font.js"], run_at: "document_start", all_frames: true }],
        }));
        run(["--extension", dir, "open", "https://example.com/"], 90000);
        run(["wait", "--fn", "!!document.getElementById('youyakutube-font-override')"], 20000);
        const probe = `(() => {
            document.head.insertAdjacentHTML('beforeend', '<style>.fa{font-family:"IconFontTest"}</style>');
            document.body.insertAdjacentHTML('beforeend', '<h1 id="t-h1">見出し</h1><p id="t-text">本文</p><i id="t-icon" class="fa fa-home">x</i><code id="t-code">code</code>');
            const s = (id) => getComputedStyle(document.getElementById(id));
            return { h1: s('t-h1').fontFamily, h1Size: s('t-h1').fontSize,
                text: s('t-text').fontFamily, textSize: s('t-text').fontSize, stroke: s('t-text').webkitTextStrokeWidth, icon: s('t-icon').fontFamily, code: s('t-code').fontFamily,
                styleIsLast: document.documentElement.lastElementChild.id === 'youyakutube-font-override' };
        })()`;
        const on = evaluate(probe);
        console.log(`enabled: ${JSON.stringify(on)}`);
        assert.match(on.h1, /^"?Courier New"?, monospace$/);
        assert.equal(on.h1Size, "20px");
        assert.equal(on.textSize, "20px");
        assert.equal(on.stroke, "0.4px");
        // アイコンフォントはページ側の指定（.fa）を保つ。
        assert.equal(on.icon, "IconFontTest");
        assert.doesNotMatch(on.code, /Courier New/);
        assert.equal(on.styleIsLast, true);

        // 設定変更（除外サイトに追加）がページを再読み込みせずに反映されること。
        // 拡張のページを開いて storage を書き換え、元のタブへ戻る。
        run(["tab", "new", "chrome://extensions"]);
        const id = evaluate(`(() => { const m = document.querySelector('extensions-manager'); const items = m.shadowRoot.querySelector('extensions-item-list').shadowRoot.querySelectorAll('extensions-item'); return [...items].find(i => i.shadowRoot.querySelector('#name').textContent.includes('font override fixture')).id; })()`);
        run(["open", `chrome-extension://${id}/options.html`]);
        evaluate(`chrome.storage.local.set({ fontOverrideExcludedSites: "example.com" }).then(() => 'set')`);
        run(["tab", "t1"]);
        run(["wait", "--fn", "!document.getElementById('youyakutube-font-override')"], 10000);
        const off = evaluate(`getComputedStyle(document.getElementById('t-h1')).fontFamily`);
        console.log(`excluded: ${off}`);
        assert.doesNotMatch(off, /Courier New/);
        console.log("font override on a real page: applied, icons/code kept, live exclusion verified");
    } finally {
        spawnSync("agent-browser", ["--session", session, "close"], { encoding: "utf8", timeout: 15000 });
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

unitTests();
if (process.env.UNIT_ONLY !== "1") browserTest();
