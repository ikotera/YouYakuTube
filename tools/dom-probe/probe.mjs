#!/usr/bin/env node
// YouYakuTube 安定化用: YouTube 動画ページの DOM 状態を時系列で記録するプローブ。
// Gemini 入口ボタン / パネル / 要約チップ / 入力欄 / 送信ボタン / video・player・再生ボタンの
// 状態を viewport 切り替え・SPA 遷移を通して screenshot + JSON snapshot + JSONL で保存する。
//
// 使い方:
//   node probe.mjs <youtube-url> [--headless] [--out <dir>] [--profile <dir> | --cdp <url>]
//
// Gemini パネルは Google アカウントへのログインが前提の機能なので、ゲストセッションでは
// 入口ボタン自体が存在しない。ただし Playwright が Chrome を「起動」すると navigator.webdriver /
// --enable-automation が付与され、Google 側がこれを検知してログイン後に強制サインアウトさせたり
// 「Verify it's you」の本人確認を要求してくることがある（自分のアカウントでの正当なテストでも発生）。
// これを避けるため、ブラウザの起動主体を Playwright にしない CDP アタッチ方式を使う:
//   1) 初回のみ: node probe.mjs --start-chrome --profile ./.chrome-profile
//      → 自動操作フラグなしの素の Chrome が remote-debugging 有効で起動し、コマンドはすぐ終了する
//        （Chrome は起動したまま残る）。そのウィンドウで手動で Google にログインする。
//   2) 本番プローブ: node probe.mjs <url> --cdp http://127.0.0.1:9333
//      → Playwright はブラウザを起動せず、手動ログイン済みの Chrome に「接続」するだけなので
//        navigator.webdriver は終始 false のまま。
// （--profile だけを指定して Playwright に直接起動させるモードも残しているが、上記の理由で
//  ログインが必要な検証には非推奨。ログイン不要な範囲の巡回にのみ使うこと。）
//
// 検出ロジックは Shared (Extension)/Resources/content.js の
// findYouTubeGeminiAskButton / findYouTubeGeminiRoot / youtubeGeminiPanelLooksOpen /
// findYouTubeGeminiChipButton / findYouTubeGeminiSummaryButton / findYouTubeGeminiTextbox /
// findYouTubeGeminiSendButton と同じセレクタ・判定を移植している。乖離させないこと。

import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");

const VIEWPORTS = [
    { label: "1280x900", width: 1280, height: 900 },
    { label: "800x900", width: 800, height: 900 },
    { label: "600x900", width: 600, height: 900 },
];

const EARLY_TIMELINE_MS = [0, 150, 300, 500, 750, 1000, 1500, 2000, 3000];
const GEMINI_POLL_DELAYS_MS = [0, 500, 500, 500, 500, 1000, 1000, 2000, 3000];
const POST_ACTION_DELAYS_MS = [300, 600, 1000, 1500, 2500, 4000];
const RESIZE_SETTLE_DELAYS_MS = [0, 300, 800, 1500, 3000];

function parseArgs(argv) {
    const args = { headless: false, out: null, url: null, profile: null, startChrome: false, cdp: null, port: 9333 };
    const rest = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--headless") args.headless = true;
        else if (a === "--out") args.out = argv[++i];
        else if (a === "--profile") args.profile = argv[++i];
        else if (a === "--start-chrome") args.startChrome = true;
        else if (a === "--cdp") args.cdp = argv[++i];
        else if (a === "--port") args.port = Number(argv[++i]);
        else rest.push(a);
    }
    args.url = rest[0] || null;
    return args;
}

const CHROME_BINARY = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

// Playwright にブラウザを「起動」させると --enable-automation / navigator.webdriver が付与され、
// Google のログインがブロックされたり強制サインアウトされたりする。そのため、ここでは
// remote-debugging-port だけを付けた素の Chrome を起動し、コマンドはすぐ終了する
// （Chrome は起動したまま残るので、その場でユーザーが手動ログインし、
//  後続の本番プローブは --cdp でこの Chrome に接続する）。
async function runStartChrome(args) {
    if (!args.profile) {
        console.error("--start-chrome には --profile <dir> の指定が必須です。");
        process.exit(1);
    }
    if (!fs.existsSync(CHROME_BINARY)) {
        console.error(`Chrome が見つかりません: ${CHROME_BINARY}`);
        process.exit(1);
    }
    const profileDir = path.resolve(args.profile);
    fs.mkdirSync(profileDir, { recursive: true });
    console.log(`[probe] 永続プロファイル: ${profileDir}`);
    console.log(`[probe] 自動操作フラグなしの Chrome を remote-debugging-port=${args.port} で起動します。`);

    const { spawn } = await import("node:child_process");
    const child = spawn(
        CHROME_BINARY,
        [
            `--user-data-dir=${profileDir}`,
            `--remote-debugging-port=${args.port}`,
            "--no-first-run",
            "--no-default-browser-check",
            "https://www.youtube.com",
        ],
        { stdio: "ignore", detached: true }
    );
    child.on("error", (err) => {
        console.error("[probe] Chrome の起動に失敗しました:", err);
    });
    child.unref();

    console.log("[probe] このウィンドウで手動で Google にログインしてください（本人確認が出た場合も手動で完了させる）。");
    console.log(`[probe] ログインが終わったら、Chrome を開いたまま次のコマンドで本番プローブを実行してください:`);
    console.log(`  node probe.mjs "<動画URL>" --cdp http://127.0.0.1:${args.port}`);
}

function timestampSlug(date) {
    const p = (n, w = 2) => String(n).padStart(w, "0");
    return (
        `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-` +
        `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
    );
}

// ---- ブラウザ側に注入する検出/操作ロジック ------------------------------------
// content.js の同名関数と挙動を揃えること（プローブ結果を実際の拡張機能の挙動として解釈できるように）。
function installProbe() {
    if (window.__probeInit) return;
    window.__probeInit = true;

    function visibleElement(el) {
        if (!el) return false;
        if (typeof el.closest === "function" && el.closest("#youyaku-panel")) return false;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > 0 &&
            rect.right > 0 &&
            rect.top < window.innerHeight &&
            rect.left < window.innerWidth &&
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.opacity !== "0"
        );
    }

    function elementLabel(el) {
        return [el.getAttribute("aria-label") || "", el.getAttribute("title") || "", el.textContent || ""]
            .join(" ")
            .replace(/\s+/g, " ")
            .trim();
    }

    function findYouTubeGeminiAskButton() {
        const dedicated = Array.from(
            document.querySelectorAll(
                "button-view-model.ytd-menu-renderer.you-chat-entrypoint-button button, " +
                    "button-view-model.you-chat-entrypoint-button button, " +
                    "button.ytSpecButtonShapeHost"
            )
        ).find((button) => visibleElement(button) && /質問する|この動画について質問|Ask/i.test(elementLabel(button)));
        if (dedicated) return dedicated;

        const candidates = document.querySelectorAll(
            'button, [role="button"], ytd-button-renderer, yt-button-shape, a, tp-yt-paper-button'
        );
        for (const el of candidates) {
            if (!visibleElement(el)) continue;
            const label = elementLabel(el);
            if (!label) continue;
            const isAskButton = label.includes("質問する") || label.includes("この動画について質問");
            const isSubmitButton = label.includes("Gemini に質問する") || label.includes("質問を入力");
            if (isAskButton && !isSubmitButton) {
                const button = el.matches("button, [role='button'], a") ? el : el.querySelector("button, [role='button'], a");
                if (button && visibleElement(button)) return button;
            }
        }
        return null;
    }

    function findYouTubeGeminiRoot() {
        const direct = document.querySelector(
            "#youchat, " +
                "ytd-engagement-panel-section-list-renderer[target-id*='youchat'], " +
                "ytd-engagement-panel-section-list-renderer[target-id*='chat']"
        );
        if (direct && visibleElement(direct)) return direct;

        return (
            Array.from(document.querySelectorAll("ytd-engagement-panel-section-list-renderer, #secondary, #below, #primary")).find(
                (el) => visibleElement(el) && elementLabel(el).includes("この動画について質問する")
            ) || null
        );
    }

    function youtubeGeminiPanelLooksOpen() {
        if (findYouTubeGeminiRoot()) return true;
        return Array.from(document.querySelectorAll("h1, h2, h3, [role='heading']")).some(
            (el) => visibleElement(el) && elementLabel(el).includes("この動画について質問する")
        );
    }

    function findYouTubeGeminiChipButton() {
        const chips = Array.from(
            document.querySelectorAll(
                "button.ytYouChatChipsDataChip, div.ytYouChatChipsDataChipWrapper button, you-chat-chips-data yt-chip-cloud-chip-renderer button"
            )
        );
        const usable = chips.filter((button) => {
            if (!visibleElement(button)) return false;
            const label = elementLabel(button);
            return /動画を要約|動画の要約|要約して|要約|summar/i.test(label);
        });
        return usable[0] || null;
    }

    function youTubeGeminiPanelRect() {
        const root = findYouTubeGeminiRoot();
        if (root) return root.getBoundingClientRect();

        const heading = Array.from(document.querySelectorAll("h1, h2, h3, [role='heading']")).find(
            (el) => visibleElement(el) && elementLabel(el).includes("この動画について質問する")
        );
        if (!heading) return null;
        const headingRect = heading.getBoundingClientRect();
        let node = heading.parentElement;
        for (let i = 0; i < 8 && node; i++) {
            const rect = node.getBoundingClientRect();
            if (rect.left <= headingRect.left + 4 && rect.right >= headingRect.right - 4 && rect.height > 180 && rect.width > 260) {
                return rect;
            }
            node = node.parentElement;
        }
        return {
            left: Math.max(0, headingRect.left - 24),
            right: window.innerWidth,
            top: Math.max(0, headingRect.top - 24),
            bottom: window.innerHeight,
        };
    }

    function isInYouTubeGeminiPanel(el) {
        if (!visibleElement(el)) return false;
        const root = findYouTubeGeminiRoot();
        if (root && root.contains(el)) return true;

        const panelRect = youTubeGeminiPanelRect();
        if (!panelRect) return false;
        const rect = el.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        return centerX >= panelRect.left && centerX <= panelRect.right && centerY >= panelRect.top && centerY <= panelRect.bottom;
    }

    function findYouTubeGeminiSummaryButton() {
        const chip = findYouTubeGeminiChipButton();
        if (chip) return chip;

        const candidates = Array.from(
            document.querySelectorAll('button, [role="button"], ytd-button-renderer, yt-button-shape, tp-yt-paper-button')
        ).filter(isInYouTubeGeminiPanel);

        const usable = candidates.filter((el) => {
            const label = elementLabel(el);
            if (!label) return false;
            if (label.includes("閉じる") || label.includes("Gemini に質問する") || label.includes("質問を入力")) return false;
            return true;
        });

        const exact = usable.find((el) => /動画を要約|動画の要約|要約して/.test(elementLabel(el)));
        if (exact) return exact.matches("button, [role='button']") ? exact : exact.querySelector("button, [role='button']") || exact;

        const summaryLike = usable.find((el) => /要約|summar/i.test(elementLabel(el)));
        if (summaryLike)
            return summaryLike.matches("button, [role='button']") ? summaryLike : summaryLike.querySelector("button, [role='button']") || summaryLike;

        const first = usable[0];
        if (first) return first.matches("button, [role='button']") ? first : first.querySelector("button, [role='button']") || first;

        const textMatches = Array.from(document.querySelectorAll("body *")).filter((el) => {
            if (!isInYouTubeGeminiPanel(el)) return false;
            const label = elementLabel(el);
            return /動画を要約|動画の要約|要約して|要約|summar/i.test(label) && !/閉じる|Gemini に質問する|質問を入力/.test(label);
        });

        for (const el of textMatches) {
            const clickable = el.closest("button, [role='button'], a, ytd-button-renderer, yt-button-shape, tp-yt-paper-button");
            if (clickable && visibleElement(clickable)) return clickable;
            if (el.getAttribute("tabindex") != null) return el;
        }
        return null;
    }

    function findYouTubeGeminiTextbox() {
        const candidates = Array.from(document.querySelectorAll('textarea, input[type="text"], [contenteditable="true"], [role="textbox"]')).filter(
            isInYouTubeGeminiPanel
        );
        return (
            candidates.find((el) => {
                const label = elementLabel(el);
                return /質問|入力|Ask|ask/i.test(label) || el.matches("textarea, input, [contenteditable='true']");
            }) || null
        );
    }

    function findYouTubeGeminiSendButton() {
        const candidates = Array.from(
            document.querySelectorAll('button, [role="button"], yt-icon-button, ytd-button-renderer, yt-button-shape, tp-yt-paper-button')
        ).filter(isInYouTubeGeminiPanel);
        return (
            candidates.find((el) => {
                const label = elementLabel(el);
                return /Gemini に質問する|送信|send|submit/i.test(label);
            }) ||
            candidates.find((el) => {
                const rect = el.getBoundingClientRect();
                return rect.width <= 72 && rect.height <= 72 && rect.left > window.innerWidth * 0.8;
            }) ||
            null
        );
    }

    function currentWatchVideoId() {
        if (location.pathname !== "/watch") return null;
        const id = new URL(location.href).searchParams.get("v");
        return id && /^[\w-]{11}$/.test(id) ? id : null;
    }

    function activateElement(el) {
        try {
            el.scrollIntoView({ block: "center", inline: "center" });
        } catch (_) {}
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
            el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        }
        el.click();
    }

    function setTextInputValue(el, text) {
        el.focus();
        el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
        if (el.matches("textarea, input")) {
            const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter) setter.call(el, text);
            else el.value = text;
        } else {
            el.textContent = text;
        }
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
    }

    function findRecommendedVideoAnchor() {
        // YouTube は関連動画欄を ytd-compact-video-renderer から
        // lockup-view-model 系コンポーネントへ移行済み（a#thumbnail が存在しない）。
        // 新旧どちらの markup でも拾えるよう、フォールバックの順で探す。
        const scopes = [
            document.querySelector("ytd-watch-next-secondary-results-renderer"),
            document.querySelector("#related"),
        ].filter(Boolean);
        for (const scope of scopes) {
            const anchor = scope.querySelector(
                'a.ytLockupViewModelContentImage[href*="/watch?v="], ' +
                    'a#thumbnail[href*="/watch?v="], ' +
                    'a[href*="/watch?v="]'
            );
            if (anchor) return anchor;
        }
        return null;
    }

    function rectOf(el) {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
    }

    function describeEl(el) {
        if (!el) return { found: false, visible: false, label: null, tag: null, rect: null };
        return { found: true, visible: visibleElement(el), label: elementLabel(el) || null, tag: el.tagName, rect: rectOf(el) };
    }

    function collectState() {
        const root = findYouTubeGeminiRoot();
        const video = document.querySelector("video");
        return {
            href: location.href,
            videoId: currentWatchVideoId(),
            viewport: { width: window.innerWidth, height: window.innerHeight },
            geminiEntryButton: describeEl(findYouTubeGeminiAskButton()),
            geminiPanel: {
                open: youtubeGeminiPanelLooksOpen(),
                rootMatched: !!root,
                rect: rectOf(root) || (() => {
                    const r = youTubeGeminiPanelRect();
                    return r ? { x: Math.round(r.left ?? r.x), y: Math.round(r.top ?? r.y), width: Math.round((r.right ?? 0) - (r.left ?? 0)), height: Math.round((r.bottom ?? 0) - (r.top ?? 0)) } : null;
                })(),
            },
            geminiChip: describeEl(findYouTubeGeminiChipButton()),
            geminiSummaryButton: describeEl(findYouTubeGeminiSummaryButton()),
            geminiTextbox: describeEl(findYouTubeGeminiTextbox()),
            geminiSendButton: describeEl(findYouTubeGeminiSendButton()),
            video: video
                ? {
                      found: true,
                      paused: video.paused,
                      currentTime: video.currentTime,
                      duration: video.duration,
                      autoplayAttr: video.hasAttribute("autoplay"),
                      autoplayProp: video.autoplay,
                      readyState: video.readyState,
                      muted: video.muted,
                      ended: video.ended,
                      rect: rectOf(video),
                  }
                : { found: false },
            player: describeEl(document.querySelector(".html5-video-player")),
            playButton: describeEl(document.querySelector("button.ytp-play-button")),
        };
    }

    window.__probe = {
        collectState,
        actions: {
            clickEntryButton: () => {
                const b = findYouTubeGeminiAskButton();
                if (!b) return false;
                activateElement(b);
                return true;
            },
            clickChip: () => {
                const b = findYouTubeGeminiChipButton();
                if (!b) return false;
                activateElement(b);
                return true;
            },
            clickSummaryButton: () => {
                const b = findYouTubeGeminiSummaryButton();
                if (!b) return false;
                activateElement(b);
                return true;
            },
            fillAndSend: (text) => {
                const box = findYouTubeGeminiTextbox();
                if (!box) return "no-textbox";
                setTextInputValue(box, text);
                const btn = findYouTubeGeminiSendButton();
                if (btn) {
                    activateElement(btn);
                    return "sent-via-button";
                }
                for (const type of ["keydown", "keypress", "keyup"]) {
                    box.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13, which: 13 }));
                }
                return "sent-via-enter";
            },
            clickRecommendedVideo: () => {
                const a = findRecommendedVideoAnchor();
                if (!a) return null;
                let videoId = null;
                try {
                    videoId = new URL(a.href).searchParams.get("v");
                } catch (_) {}
                try {
                    a.scrollIntoView({ block: "center", inline: "center" });
                } catch (_) {}
                a.click();
                return videoId;
            },
        },
    };
}

// ---- Node 側オーケストレーション ---------------------------------------------

async function main() {
    const args = parseArgs(process.argv.slice(2));

    if (args.startChrome) {
        await runStartChrome(args);
        return;
    }

    if (!args.url) {
        console.error('使い方: node probe.mjs "<youtube-url>" [--headless] [--out <dir>] [--profile <dir> | --cdp <url>]');
        console.error("初回ログイン: node probe.mjs --start-chrome --profile <dir>");
        process.exit(1);
    }

    const runId = timestampSlug(new Date());
    const outDir = args.out ? path.resolve(args.out) : path.join(PROJECT_ROOT, "artifacts", "youtube-probe", runId);
    const screenshotsDir = path.join(outDir, "screenshots");
    const domSnapshotsDir = path.join(outDir, "dom-snapshots");
    fs.mkdirSync(screenshotsDir, { recursive: true });
    fs.mkdirSync(domSnapshotsDir, { recursive: true });

    const jsonlPath = path.join(outDir, "state.jsonl");
    const consoleLogPath = path.join(outDir, "console.ndjson");
    const metaPath = path.join(outDir, "meta.json");

    fs.writeFileSync(
        metaPath,
        JSON.stringify(
            {
                url: args.url,
                startedAt: new Date().toISOString(),
                headless: args.headless,
                profile: args.profile ? path.resolve(args.profile) : null,
                cdp: args.cdp,
                viewports: VIEWPORTS,
                node: process.version,
            },
            null,
            2
        )
    );

    let seq = 0;
    const summary = [];

    console.log(`[probe] 出力先: ${outDir}`);

    // 3 通りの起動方式:
    //  --cdp <url>    : 手動ログイン済みの素の Chrome に接続するだけ（推奨・ログインが要る検証はこれ）
    //  --profile <dir>: Playwright が直接起動する永続プロファイル（自動化フラグが付くのでログイン不要な範囲向け）
    //  指定なし       : 使い捨てコンテキスト（ゲスト相当）
    let browser = null;
    let context;
    let usingCdp = false;
    let cdpPage = null;

    if (args.cdp) {
        console.log(`[probe] 既存の Chrome に接続中: ${args.cdp} ...`);
        usingCdp = true;
        browser = await chromium.connectOverCDP(args.cdp);
        context = browser.contexts()[0];
        if (!context) {
            console.error("[probe] 接続先の Chrome にブラウジングコンテキストが見つかりません。");
            process.exit(1);
        }
        cdpPage = await context.newPage();
        await cdpPage.setViewportSize(VIEWPORTS[0]);
    } else {
        console.log(`[probe] Chrome を起動中 (headless=${args.headless}, profile=${args.profile || "ephemeral"})...`);
        const launchOptions = {
            channel: "chrome",
            headless: args.headless,
            viewport: VIEWPORTS[0],
        };
        if (args.profile) {
            const profileDir = path.resolve(args.profile);
            context = await chromium.launchPersistentContext(profileDir, launchOptions);
        } else {
            browser = await chromium.launch({ channel: "chrome", headless: args.headless });
            context = await browser.newContext({ viewport: VIEWPORTS[0] });
        }
    }

    const page = cdpPage || context.pages()[0] || (await context.newPage());

    page.on("console", (msg) => {
        fs.appendFileSync(
            consoleLogPath,
            JSON.stringify({ t: new Date().toISOString(), type: msg.type(), text: msg.text() }) + "\n"
        );
    });
    page.on("pageerror", (err) => {
        fs.appendFileSync(consoleLogPath, JSON.stringify({ t: new Date().toISOString(), type: "pageerror", text: String(err) }) + "\n");
    });

    async function ensureProbeInjected() {
        const has = await page.evaluate(() => !!window.__probeInit).catch(() => false);
        if (!has) await page.evaluate(installProbe);
    }

    async function capture(ctx, label) {
        seq += 1;
        const idx = String(seq).padStart(3, "0");
        await ensureProbeInjected();
        let state;
        try {
            state = await page.evaluate(() => window.__probe.collectState());
        } catch (err) {
            state = { error: String(err) };
        }
        const now = Date.now();
        const elapsedMs = now - ctx.navStart;
        const fileBase = `${idx}_${ctx.viewportLabel}_${label}`;
        const screenshotRel = path.join("screenshots", `${fileBase}.png`);
        const domRel = path.join("dom-snapshots", `${fileBase}.json`);
        try {
            await page.screenshot({ path: path.join(outDir, screenshotRel) });
        } catch (err) {
            fs.appendFileSync(consoleLogPath, JSON.stringify({ t: new Date().toISOString(), type: "screenshot-error", text: String(err) }) + "\n");
        }
        const record = {
            seq,
            label,
            phase: ctx.phase,
            viewport: ctx.viewportLabel,
            elapsedMs,
            wallClock: new Date(now).toISOString(),
            screenshot: screenshotRel,
            domSnapshot: domRel,
            state,
        };
        fs.writeFileSync(path.join(outDir, domRel), JSON.stringify(record, null, 2));
        fs.appendFileSync(jsonlPath, JSON.stringify(record) + "\n");
        const g = state.geminiPanel || {};
        const v = state.video || {};
        console.log(
            `[${idx}] ${ctx.viewportLabel} ${ctx.phase}/${label} +${elapsedMs}ms geminiOpen=${!!g.open} entry=${state.geminiEntryButton?.found} chip=${state.geminiChip?.found} textbox=${state.geminiTextbox?.found} video.paused=${v.found ? v.paused : "n/a"}`
        );
        summary.push({ seq, label, phase: ctx.phase, viewport: ctx.viewportLabel, elapsedMs });
        return record;
    }

    async function waitUntilElapsed(ctx, targetMs) {
        const remaining = targetMs - (Date.now() - ctx.navStart);
        if (remaining > 0) await page.waitForTimeout(remaining);
    }

    async function pollCapture(ctx, label, delaysMs) {
        const records = [];
        for (const d of delaysMs) {
            if (d > 0) await page.waitForTimeout(d);
            records.push(await capture(ctx, label));
        }
        return records;
    }

    // Gemini 入口 → パネル → チップ/入力欄 → 送信、までの一連のフローを記録する。
    async function runGeminiFlow(ctx) {
        for (const t of EARLY_TIMELINE_MS) {
            await waitUntilElapsed(ctx, t);
            await capture(ctx, `early-t${t}ms`);
        }

        await capture(ctx, "pre-gemini-entry-click");
        const clicked = await page.evaluate(() => window.__probe.actions.clickEntryButton());
        await capture(ctx, clicked ? "gemini-entry-clicked" : "gemini-entry-not-found");
        if (!clicked) return;

        const pollRecords = await pollCapture(ctx, "gemini-panel-poll", GEMINI_POLL_DELAYS_MS);
        const last = pollRecords[pollRecords.length - 1].state;

        if (last.geminiChip && last.geminiChip.found) {
            await page.evaluate(() => window.__probe.actions.clickChip());
            await pollCapture(ctx, "post-chip-click", POST_ACTION_DELAYS_MS);
        } else if (last.geminiSummaryButton && last.geminiSummaryButton.found) {
            await page.evaluate(() => window.__probe.actions.clickSummaryButton());
            await pollCapture(ctx, "post-summary-button-click", POST_ACTION_DELAYS_MS);
        } else if (last.geminiTextbox && last.geminiTextbox.found) {
            const result = await page.evaluate(() => window.__probe.actions.fillAndSend("動画を要約して"));
            await capture(ctx, `post-fill-send-${result}`);
            await pollCapture(ctx, "post-send", POST_ACTION_DELAYS_MS);
        } else {
            await capture(ctx, "gemini-no-actionable-element");
        }
    }

    try {
        console.log(`[probe] navigate: ${args.url}`);
        await page.goto(args.url, { waitUntil: "domcontentloaded", timeout: 30000 });
        await ensureProbeInjected();

        let ctx = { navStart: Date.now(), phase: "initial-video", viewportLabel: VIEWPORTS[0].label };
        await page.waitForSelector("video", { timeout: 15000 }).catch(() => {});
        await runGeminiFlow(ctx);

        // 残りの viewport へ切り替え、レイアウト変化を記録する（Gemini 操作は再実行しない）。
        for (const vp of VIEWPORTS.slice(1)) {
            await page.setViewportSize({ width: vp.width, height: vp.height });
            const resizeCtx = { navStart: Date.now(), phase: `resize-${vp.label}`, viewportLabel: vp.label };
            await pollCapture(resizeCtx, "post-resize", RESIZE_SETTLE_DELAYS_MS);
        }

        // おすすめ動画クリック → SPA 遷移の検証は最も安定するメイン viewport で行う。
        await page.setViewportSize({ width: VIEWPORTS[0].width, height: VIEWPORTS[0].height });
        const preClickCtx = { navStart: Date.now(), phase: "pre-related-click", viewportLabel: VIEWPORTS[0].label };
        const preClickRecord = await capture(preClickCtx, "viewport-restored");
        const originalVideoId = preClickRecord.state.videoId;

        const clickedVideoId = await page.evaluate(() => window.__probe.actions.clickRecommendedVideo());
        if (!clickedVideoId) {
            console.log("[probe] おすすめ動画のアンカーが見つからず、SPA 遷移の検証をスキップしました。");
        } else {
            console.log(`[probe] おすすめ動画をクリック: videoId=${clickedVideoId}`);
            try {
                await page.waitForFunction(
                    (origId) => {
                        if (location.pathname !== "/watch") return false;
                        const id = new URL(location.href).searchParams.get("v");
                        return id && id !== origId;
                    },
                    originalVideoId,
                    { timeout: 15000 }
                );
            } catch (err) {
                console.log("[probe] SPA 遷移の URL 変化を待機中にタイムアウトしました:", String(err));
            }
            const spaCtx = { navStart: Date.now(), phase: "post-spa-navigation", viewportLabel: VIEWPORTS[0].label };
            await runGeminiFlow(spaCtx);
        }
    } catch (err) {
        console.error("[probe] エラー:", err);
        fs.appendFileSync(consoleLogPath, JSON.stringify({ t: new Date().toISOString(), type: "fatal", text: String(err) }) + "\n");
    } finally {
        if (usingCdp) {
            // 実ブラウザ（ユーザーが手動ログインした Chrome）は閉じない。自分が開いたタブだけ閉じる。
            // browser.close() は呼ばない（connected 時は disconnect 用途だが、既存コンテキストへの
            // 影響を避けるため、プロセス終了に伴う自然な切断に任せる）。
            await cdpPage.close().catch(() => {});
        } else if (browser) {
            await browser.close();
        } else {
            await context.close();
        }
    }

    fs.writeFileSync(
        metaPath,
        JSON.stringify(
            {
                url: args.url,
                startedAt: JSON.parse(fs.readFileSync(metaPath, "utf8")).startedAt,
                finishedAt: new Date().toISOString(),
                headless: args.headless,
                viewports: VIEWPORTS,
                node: process.version,
                totalSnapshots: seq,
            },
            null,
            2
        )
    );

    console.log(`[probe] 完了: ${seq} 件のスナップショットを記録しました。`);
    console.log(`[probe] 出力先: ${outDir}`);
}

main();
