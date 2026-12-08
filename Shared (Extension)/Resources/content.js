// YouYakuTube content script
// YouTube の watch ページで字幕パネルを操作し、取得した字幕を background へ渡す。
// API キーと AI API 通信はネイティブ側に閉じ込め、このページスクリプトでは扱わない。

"use strict";

// ChromeでもSafariと同じ`browser.*`表記を使えるようにする。
if (!globalThis.browser && globalThis.chrome) globalThis.browser = globalThis.chrome;

const DEV_BUILD = "dev-20261208-chat";
const PANEL_ID = "youyaku-panel";
const WATCH_BUTTON_ID = "youyaku-watch-button";
const SUMMARY_BUTTON_LABEL = "YouYakuTube";
const BRAND_LOGO_PATH = "images/youyakutube-logo.png";
const TRANSCRIPT_BUTTON_WAIT_MS = 2500;
const TRANSCRIPT_CONTENT_WAIT_MS = 12000;
const TRANSCRIPT_MIN_OBSERVE_MS = 1200;
const TRANSCRIPT_STABLE_MS = 800;
const MAIN_VIDEO_STABLE_MS = 800;
const AD_WAIT_TIMEOUT_MS = 180000;
const DEFAULT_COMPRESSION_RATIO = 5;
const MIN_COMPRESSION_RATIO = 2;
const MAX_COMPRESSION_RATIO = 100;
const isMobile = location.hostname === "m.youtube.com";
const isIOSDevice = /iPad|iPhone|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const PAGE_DEFAULTS = {
    autoSummarizeOnWatchOpen: true,
    pauseOnWatchOpen: true,
    debugMode: false,
    compressionRatio: DEFAULT_COMPRESSION_RATIO,
    defaultPlaybackSpeed: 1,
    wheelPlaybackControls: true,
    playbackWheelSensitivity: 1,
    volumeWheelSensitivity: 2,
    splitPlayerView: true,
};
let userPlayIntentUntil = 0;
let userAllowedPlaybackVideoId = "";
let playbackListenersInstalled = false;
let scheduledPauseVideoId = "";
const initialPauseTimers = new Set();
let cachedPageSettings = null;
let transcriptAttemptGeneration = 0;
let activeTranscriptAttempt = null;
const transcriptCacheByVideoId = new Map();
let automaticSummaryVideoId = "";
let lastMobilePageProbeKey = "";
let panelAnchorButton = null;
let panelViewportFrame = 0;
// YouTube が説明欄を作り直しても、生成途中の内容とイベントを同じ要素で保持する。
let summaryPanel = null;
let panelMountObserver = null;
let panelMountRoots = [];
let panelMountFrame = 0;
let panelContext = null;
let panelLoading = false;
let panelCollapsed = false;
let postAdPauseTimer = 0;

// ---- 動画情報と設定 -----------------------------------------------------------

function canonicalWatchUrl(videoId) {
    return `https://www.youtube.com/watch?v=${videoId}`;
}

async function loadPageSettings() {
    if (cachedPageSettings) return cachedPageSettings;
    try {
        cachedPageSettings = { ...PAGE_DEFAULTS, ...(await withDeadline(browser.storage.local.get(Object.keys(PAGE_DEFAULTS)), 5000, "設定の読み込み")) };
        return cachedPageSettings;
    } catch (_) {
        cachedPageSettings = { ...PAGE_DEFAULTS };
        return cachedPageSettings;
    }
}

if (browser.storage && browser.storage.onChanged) {
    browser.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local" || !cachedPageSettings) return;
        for (const key of Object.keys(PAGE_DEFAULTS)) {
            if (Object.prototype.hasOwnProperty.call(changes, key)) {
                cachedPageSettings = {
                    ...cachedPageSettings,
                    [key]: changes[key].newValue ?? PAGE_DEFAULTS[key],
                };
                if (key === "pauseOnWatchOpen") {
                    if (cachedPageSettings.pauseOnWatchOpen) scheduleInitialPause();
                    else clearInitialPauseTimers();
                }
                if (key === "autoSummarizeOnWatchOpen" &&
                    cachedPageSettings.autoSummarizeOnWatchOpen) {
                    scheduleAutomaticSummary();
                }
                if (key === "debugMode" && cachedPageSettings.debugMode) {
                    scheduleMobilePageProbe();
                }
                if (key === "compressionRatio" && panelContext && !panelLoading) {
                    panelContext.compressionRatio = normalizeCompressionRatio(cachedPageSettings.compressionRatio);
                    updateDesktopPanelState();
                }
                if (["defaultPlaybackSpeed", "wheelPlaybackControls", "playbackWheelSensitivity",
                    "volumeWheelSensitivity", "splitPlayerView"].includes(key)) {
                    playbackControls.configure(cachedPageSettings);
                }
            }
        }
    });
}

function debugModeEnabled() {
    return !!(cachedPageSettings && cachedPageSettings.debugMode);
}

function normalizeCompressionRatio(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return DEFAULT_COMPRESSION_RATIO;
    // 設定ポップアップと要約パネルの値を同じ整数単位で扱う。
    return Math.round(Math.min(MAX_COMPRESSION_RATIO, Math.max(MIN_COMPRESSION_RATIO, parsed)));
}

// ページへ埋め込むロゴは拡張機能内の資産を参照する。fixture などで
// getURL が空文字を返す場合も相対パスへフォールバックし、文字ラベルは残す。
function extensionAssetUrl(path) {
    try {
        return browser.runtime.getURL(path) || path;
    } catch (_) {
        return path;
    }
}

// 通常時だけブランドマークを添え、字幕取得中などの進捗表示は短い文字列にする。
// textContent を直接更新すると img が失われるため、ラベル変更をこの関数へ集約する。
function setWatchButtonLabel(button, label) {
    if (!button) return;
    // 統合ヘッダーではブランドを消さず、進捗はステータス欄へ表示する。
    if (button.closest(".youyaku-unified-header")) {
        const task = button.closest(".youyaku-unified-header").querySelector(".youyaku-task-status");
        task.textContent = String(label).trim() === SUMMARY_BUTTON_LABEL ? "" : label;
        return;
    }
    button.replaceChildren();
    if (label === SUMMARY_BUTTON_LABEL) {
        const logo = document.createElement("img");
        logo.className = "youyaku-watch-logo";
        logo.src = extensionAssetUrl(BRAND_LOGO_PATH);
        logo.alt = "";
        logo.setAttribute("aria-hidden", "true");
        button.appendChild(logo);
    }
    const text = document.createElement("span");
    text.textContent = label;
    button.appendChild(text);
}

// 添付された単色ピクトグラムをSVGで描く。currentColorだけを使うため、
// 小さなボタンでも輪郭を保ち、白抜き表示と無効時のグレー表示を共用できる。
function controlIcon(name) {
    const paths = {
        play: '<path d="M6 3.5a1 1 0 0 1 1.5-.87l14 8.5a1 1 0 0 1 0 1.74l-14 8.5A1 1 0 0 1 6 20.5z" fill="currentColor" stroke="none"/>',
        pause: '<rect x="5" y="3" width="5" height="18" rx="2" fill="currentColor" stroke="none"/><rect x="14" y="3" width="5" height="18" rx="2" fill="currentColor" stroke="none"/>',
        "volume-up": '<path d="M3 9h4l5-5v16l-5-5H3z" fill="currentColor" stroke="none"/><path d="M15 9q4 3 0 6M17.5 6q7 6 0 12M20 3q10 9 0 18" stroke-width="1.8"/>',
        "volume-down": '<path d="M3 9h4l5-5v16l-5-5H3z" fill="currentColor" stroke="none"/><path d="M16 9q4 3 0 6"/>',
        pin: '<path d="M15 2l7 7-2 2-2-1-4 5v3l-2 2-4-4-6 6 4-8-3-3 2-2h3l5-4-1-1z" fill="currentColor" stroke="none"/>',
        "compression-up": '<path d="M12 2v6M8 5l4 4 4-4M4 12h16M12 22v-6M8 19l4-4 4 4"/>',
        "compression-down": '<path d="M4 3h16M4 21h16M12 7v10M8 10l4-4 4 4M8 14l4 4 4-4"/>',
        regenerate: '<path d="M20 7A9 9 0 1 0 20 17M20 3v5h-5"/>',
        copy: '<rect x="3" y="6" width="13" height="16" rx="3"/><path d="M8 2h10a3 3 0 0 1 3 3v12"/>',
        back: '<path d="M9 5l-6 6 6 6M3 11h12a5 5 0 0 1 0 10H5"/>',
        close: '<path d="M5 5l14 14M19 5L5 19" stroke-width="2"/>',
    };
    if (name.startsWith("speed")) {
        // 時計の針の方向: 2時（上げる）・11時（1倍）・8時（下げる）。
        const end = name === "speed-up" ? "17.2 9" : name === "speed-down" ? "6.8 15" : "9 6.8";
        paths[name] = `<path d="M7.5 16.5l-1.9 1.9a9 9 0 1 1 12.8 0l-1.9-1.9"/><path class="youyaku-gauge-needle" d="M12 12L${end}"/><circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none"/>`;
    }
    return `<svg class="youyaku-control-icon${name.startsWith("speed") ? " youyaku-speed-icon" : ""}${name === "pin" ? " youyaku-pin-icon" : ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths[name] || ""}</svg>`;
}

function iconButton(name, label, attributes = "") {
    return `<button type="button" class="youyaku-icon-button youyaku-${name}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}" ${attributes}>${controlIcon(name)}</button>`;
}

// ---- スタイル注入（新規 CSS ファイルを避け、JS から挿入） --------------------

function injectStyles() {
    if (document.getElementById("youyaku-styles")) return;
    const style = document.createElement("style");
    style.id = "youyaku-styles";
    let budoFontUrl = "";
    try {
        budoFontUrl = browser.runtime.getURL("fonts/FOT-BudoStd-L.otf");
    } catch (_) {
        // iOS やフォント未導入環境では local()/system-ui へフォールバックする。
    }
    const budoFontSource = budoFontUrl
        ? `url("${budoFontUrl}") format("opentype"), `
        : "";
    style.textContent = `
@font-face {
    font-family: "YouYakuTube Budo";
    src: ${budoFontSource}local("BudoStd-L"), local("FOT-Budo Std L"), local("FOT-ぶどう Std L");
    font-style: normal;
    font-weight: 400;
    font-display: swap;
}
#${PANEL_ID} {
    position: fixed;
    z-index: 2147483000;
    box-sizing: border-box;
    width: min(760px, calc(100vw - 24px));
    height: min(840px, calc(100vh - 24px));
    max-height: calc(100vh - 24px);
    display: none;
    flex-direction: column;
    overflow: hidden;
    background-color: #fff;
    color: #111;
    border-radius: 14px;
    box-shadow: 0 8px 40px rgba(0, 0, 0, 0.32);
    font: 14px/1.55 system-ui, -apple-system, sans-serif;
    color-scheme: light dark;
}
#${PANEL_ID}.is-sheet {
    bottom: auto;
    width: min(760px, calc(100vw - 16px));
    max-width: calc(100vw - 16px);
    border-radius: 14px;
}
/* デスクトップでは説明欄と同じ幅の通常要素にする。本文には独立した
   スクロールを作らず、動画固定時も下側ペインのスクロールだけで読める。 */
#${PANEL_ID}.is-inline {
    position: relative;
    z-index: auto;
    width: 100%;
    height: auto;
    max-height: none;
    min-width: 0;
    flex: 0 0 auto;
    margin: 16px 0;
    overflow: visible;
    background: var(--yt-spec-badge-chip-background, #f2f2f2);
    color: var(--yt-spec-text-primary, #0f0f0f);
    box-shadow: none;
    border: 1px solid var(--yt-spec-10-percent-layer, rgba(128,128,128,0.25));
}
#${PANEL_ID}.is-inline .youyaku-header {
    position: sticky;
    top: var(--ytd-masthead-height, 56px);
    z-index: 1;
    flex-wrap: wrap;
    border-radius: 14px 14px 0 0;
    background: var(--yt-spec-base-background, #fff);
}
html.youyaku-split-view #${PANEL_ID}.is-inline .youyaku-header { top: 0; }
#${PANEL_ID}.is-inline .youyaku-body {
    overflow: visible;
    overflow-wrap: anywhere;
}
/* YouTubeの色変数がmetadata内にだけ定義される構造でも、サイト自身の
   テーマ属性へ追従する。OSの配色設定とYouTubeのテーマは独立している。 */
html[dark] #${PANEL_ID}.is-inline { background: #272727; color: #f1f1f1; }
html[dark] #${PANEL_ID}.is-inline .youyaku-header { background: #212121; }
#${PANEL_ID} .youyaku-header {
    position: relative;
    flex: 0 0 auto;
    min-height: 58px;
    box-sizing: border-box;
    padding: 10px 12px;
    display: flex;
    align-items: center;
    gap: 5px;
    border-bottom: 1px solid rgba(128,128,128,0.25);
    background: inherit;
}
#${PANEL_ID} .youyaku-title-block {
    flex: 1 1 auto;
    min-width: 96px;
    overflow: hidden;
}
#${PANEL_ID} .youyaku-brand-title {
    display: flex;
    align-items: center;
    gap: 7px;
}
#${PANEL_ID} .youyaku-panel-logo {
    flex: 0 0 auto;
    width: 30px;
    height: 21px;
    object-fit: cover;
    border-radius: 5px;
}
#${WATCH_BUTTON_ID} .youyaku-watch-logo {
    flex: 0 0 auto;
    width: 32px;
    height: 23px;
    object-fit: contain;
    border-radius: 4px;
}
#${PANEL_ID} h3 {
    margin: 0;
    font-size: 17px;
    white-space: nowrap;
}
#${PANEL_ID} .youyaku-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 14px 18px 18px;
    font-family: "YouYakuTube Budo", system-ui, -apple-system, sans-serif;
    font-size: 16px;
    line-height: 1.62;
    font-weight: 400;
}
#${PANEL_ID}.is-sheet .youyaku-header {
    padding-left: max(12px, env(safe-area-inset-left));
    padding-right: max(12px, env(safe-area-inset-right));
}
#${PANEL_ID}.is-sheet .youyaku-body {
    padding-left: max(18px, env(safe-area-inset-left));
    padding-right: max(18px, env(safe-area-inset-right));
    padding-bottom: max(32px, calc(env(safe-area-inset-bottom) + 18px));
    scroll-padding-bottom: max(32px, calc(env(safe-area-inset-bottom) + 18px));
    -webkit-overflow-scrolling: touch;
    touch-action: pan-y;
}
#${PANEL_ID}.is-sheet .youyaku-header button {
    min-height: 44px;
}
#${PANEL_ID} .youyaku-body * {
    font-family: "YouYakuTube Budo", system-ui, -apple-system, sans-serif;
}
#${PANEL_ID} .youyaku-body h4 { font-size: 16px; }
#${PANEL_ID} .youyaku-version { margin: 2px 0 0; opacity: 0.5; font-size: 11px; font-variant-numeric: tabular-nums; }
#${PANEL_ID} h4 { margin: 16px 0 5px; opacity: 0.72; }
#${PANEL_ID} ul { margin: 4px 0; padding-left: 20px; }
#${PANEL_ID} li { margin: 3px 0; }
#${PANEL_ID} .youyaku-header button {
    flex: 0 0 auto;
    min-height: 36px;
    padding: 5px 9px;
    border: 1px solid rgba(128,128,128,0.4); border-radius: 8px;
    background: rgba(128,128,128,0.08); color: inherit; cursor: pointer; font-size: 13px;
    white-space: nowrap;
}
#${PANEL_ID} .youyaku-header button[disabled] { opacity: 0.45; cursor: default; }
#${PANEL_ID} .youyaku-compression-control {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    font-size: 12px;
}
#${PANEL_ID} .youyaku-compression {
    box-sizing: border-box;
    width: 58px;
    min-height: 36px;
    padding: 5px 6px;
    border: 1px solid rgba(128,128,128,0.4);
    border-radius: 8px;
    background: rgba(128,128,128,0.08);
    color: inherit;
    font: inherit;
    font-variant-numeric: tabular-nums;
}
#${PANEL_ID} .youyaku-compression:invalid { border-color: #d33; }
#${PANEL_ID} .youyaku-close {
    min-width: 36px;
    padding: 0;
    border-color: transparent;
    background: transparent;
    font-size: 20px;
}
#${PANEL_ID} .youyaku-timestamp {
    color: #0a84ff;
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    text-decoration: none;
}
#${PANEL_ID} .youyaku-timestamp:hover { text-decoration: underline; }
#${PANEL_ID} .youyaku-chat {
    margin-top: 22px;
    padding-top: 6px;
    border-top: 1px solid rgba(128,128,128,0.25);
}
#${PANEL_ID} .youyaku-chat-suggestions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin: 6px 0 10px;
}
#${PANEL_ID} .youyaku-chat-chip {
    max-width: 100%;
    box-sizing: border-box;
    padding: 6px 12px;
    border: 1px solid rgba(128,128,128,0.4);
    border-radius: 16px;
    background: rgba(128,128,128,0.1);
    color: inherit;
    font: inherit;
    font-size: 14px;
    line-height: 1.4;
    text-align: left;
    cursor: pointer;
    overflow-wrap: anywhere;
}
#${PANEL_ID} .youyaku-chat-chip:hover:not([disabled]) { background: rgba(128,128,128,0.22); }
#${PANEL_ID} .youyaku-chat-chip[disabled],
#${PANEL_ID} .youyaku-chat-send[disabled] { opacity: 0.45; cursor: default; }
#${PANEL_ID} .youyaku-chat-log { display: flex; flex-direction: column; gap: 10px; margin: 6px 0 10px; }
#${PANEL_ID} .youyaku-chat-log:empty { display: none; }
#${PANEL_ID} .youyaku-chat-msg {
    max-width: 92%;
    box-sizing: border-box;
    padding: 8px 12px;
    border-radius: 12px;
    background: rgba(128,128,128,0.14);
    overflow-wrap: anywhere;
}
#${PANEL_ID} .youyaku-chat-msg.is-user {
    align-self: flex-end;
    background: rgba(10,132,255,0.2);
    white-space: pre-wrap;
}
#${PANEL_ID} .youyaku-chat-msg p { margin: 0 0 6px; }
#${PANEL_ID} .youyaku-chat-msg p:last-child, #${PANEL_ID} .youyaku-chat-msg ul:last-child, #${PANEL_ID} .youyaku-chat-msg ol:last-child { margin-bottom: 0; }
#${PANEL_ID} .youyaku-chat-msg ol { margin: 4px 0; padding-left: 22px; }
#${PANEL_ID} .youyaku-chat-msg.is-pending::after {
    content: "回答中…";
    display: block;
    margin-top: 4px;
    font-size: 12px;
    opacity: 0.6;
}
#${PANEL_ID} .youyaku-chat-msg.is-error { background: rgba(221,51,51,0.14); color: #d33; }
html[dark] #${PANEL_ID} .youyaku-chat-msg.is-error { color: #ff8a80; }
#${PANEL_ID} .youyaku-chat-form { display: flex; gap: 8px; align-items: flex-end; }
#${PANEL_ID} .youyaku-chat-input {
    flex: 1 1 auto;
    min-width: 0;
    box-sizing: border-box;
    min-height: 40px;
    max-height: 160px;
    padding: 8px 10px;
    border: 1px solid rgba(128,128,128,0.4);
    border-radius: 10px;
    background: rgba(128,128,128,0.08);
    color: inherit;
    font: inherit;
    font-size: 15px;
    line-height: 1.45;
    resize: vertical;
}
#${PANEL_ID} .youyaku-chat-input:focus { outline: 2px solid rgba(10,132,255,0.6); outline-offset: 0; }
#${PANEL_ID} .youyaku-chat-send {
    flex: 0 0 auto;
    min-height: 40px;
    padding: 6px 16px;
    border: 0;
    border-radius: 20px;
    background: #0a84ff;
    color: #fff;
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
}
#${PANEL_ID}.is-sheet .youyaku-chat-send, #${PANEL_ID}.is-sheet .youyaku-chat-chip { min-height: 44px; }
#${PANEL_ID} .youyaku-error { color: #d33; }
#${PANEL_ID} .youyaku-muted { opacity: 0.7; font-size: 13px; }
@media (max-width: 520px) {
    #${PANEL_ID} .youyaku-header { flex-wrap: wrap; }
    #${PANEL_ID} .youyaku-title-block { flex: 1 1 calc(100% - 190px); }
    #${PANEL_ID} .youyaku-compression-control { order: 2; }
}
@media (prefers-color-scheme: dark) {
    #${PANEL_ID} { background-color: #1f1f1f; color: #f5f5f5; }
}
`;
    (document.head || document.documentElement).appendChild(style);
}

// ---- 要約リクエスト ----------------------------------------------------------

function currentVideoTitle() {
    // YouTube はタイトル要素を複数回差し替えるため、固定ID一つに依存しない。
    const watchTitle = document.querySelector(
        "ytd-watch-metadata h1 yt-formatted-string, ytd-watch-metadata #title yt-formatted-string, " +
        "#above-the-fold h1 yt-formatted-string, h1.ytd-watch-metadata"
    );
    if (watchTitle && watchTitle.textContent.trim()) return watchTitle.textContent.trim();
    return document.title.replace(/\s*-\s*YouTube\s*$/, "").trim();
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// 行頭がタイムスタンプ（0:00 / 1:23 / 1:02:03）の行数を数える。
function countTimestampLines(text) {
    return (text || "").split("\n")
        .filter((l) => /^\s*\d{1,2}:\d{2}(?::\d{2})?(?:\s|$)/.test(l.trim()))
        .length;
}

function panelTitle(panel) {
    if (!panel) return "";
    const title = panel.querySelector(
        "ytd-engagement-panel-title-header-renderer #title-text, " +
        "ytd-engagement-panel-title-header-renderer #title, " +
        "#title-text, #title"
    );
    return (title && title.textContent || "").replace(/\s+/g, " ").trim();
}

function transcriptViewHost() {
    const hosts = Array.from(document.querySelectorAll("[data-target-id]"))
        .filter((el) => {
            const id = String(el.getAttribute("data-target-id") || "").toLowerCase();
            return id === "pamodern_transcript_view" || id.includes("transcript");
        });
    return hosts.find((el) => transcriptElementIsRendered(
        el.closest("ytd-engagement-panel-section-list-renderer") || el
    )) || null;
}

function transcriptElementIsRendered(el) {
    if (!el || el.closest("[hidden]")) return false;
    const engagementPanel = el.closest("ytd-engagement-panel-section-list-renderer");
    const panelVisibility = engagementPanel && engagementPanel.getAttribute("visibility") || "";
    if (/HIDDEN/i.test(panelVisibility)) return false;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
}

function transcriptPanelDiagnostics() {
    return Array.from(document.querySelectorAll("ytd-engagement-panel-section-list-renderer"))
        .map((panel) => {
            const sectionTargets = Array.from(panel.querySelectorAll("[data-target-id], [target-id]"))
                .map((el) => ({
                    tag: el.tagName.toLowerCase(),
                    dataTargetId: el.getAttribute("data-target-id") || "",
                    targetId: el.getAttribute("target-id") || "",
                }))
                .filter((item) => item.dataTargetId || item.targetId)
                .slice(0, 12);
            return {
                targetId: panel.getAttribute("target-id") || "",
                visibility: panel.getAttribute("visibility") || "",
                hidden: panel.hasAttribute("hidden"),
                title: panelTitle(panel),
                timestampLines: countTimestampLines(panel.innerText || ""),
                sectionTargets,
            };
        });
}

// 文字起こしパネルを「タイムスタンプ行が最も多い可視 engagement パネル」で判定する。
// パネル名（文字起こし / 動画の関連情報 / structured-description 等）や
// セグメント要素名に依存しない。innerText は非表示タブを除外するため、
// タブ切替 UI でも選択中（文字起こし）タブだけを拾える。
function transcriptPanelContainer() {
    const panels = Array.from(document.querySelectorAll("ytd-engagement-panel-section-list-renderer"));
    const host = transcriptViewHost();
    const hostPanel = host && host.closest("ytd-engagement-panel-section-list-renderer");
    if (hostPanel && transcriptElementIsRendered(hostPanel)) return hostPanel;

    const expandedTranscriptPanel = panels.find((p) => {
        if (!transcriptElementIsRendered(p)) return false;
        const targetId = p.getAttribute("target-id") || "";
        const visibility = p.getAttribute("visibility") || "";
        return /transcript/i.test(targetId) && /EXPANDED/i.test(visibility);
    });
    if (expandedTranscriptPanel) return expandedTranscriptPanel;

    // タイムスタンプ数だけで選ぶとチャプターパネルを誤認するため、
    // transcript 固有の host / segment を含むパネルだけを候補にする。
    const segmentPanel = panels.find((p) => transcriptElementIsRendered(p) && !!p.querySelector(
        "transcript-segment-view-model, ytd-transcript-segment-renderer, yt-transcript-segment-renderer"
    ));
    if (segmentPanel) return segmentPanel;
    return panels.find((p) =>
        transcriptElementIsRendered(p) && /transcript/i.test(p.getAttribute("target-id") || "")
    ) || null;
}

// 要約の材料を読み終えた文字起こしは、動画横の「関連情報」パネルに残さない。
// YouTubeには説明、コメント、チャプターも同じ engagement panel として存在するため、
// transcriptPanelContainer() が特定した文字起こしだけを閉じる。
function hideTranscriptRelatedPanel(reason = "transcript-read") {
    const panel = transcriptPanelContainer();
    if (!panel || !transcriptElementIsRendered(panel)) return false;
    const closeButton = Array.from(panel.querySelectorAll("button, yt-button-shape button"))
        .find((button) => /^(close transcript|文字起こしを閉じる|閉じる)$/i.test(
            String(button.getAttribute("aria-label") || button.getAttribute("title") || button.textContent || "").trim()
        ));
    if (!closeButton) {
        logEvent("transcript-panel-close-unavailable", {
            reason,
            targetId: panel.getAttribute("target-id") || "",
            title: panelTitle(panel),
        });
        return false;
    }
    closeButton.click();
    logEvent("transcript-panel-hidden", {
        reason,
        targetId: panel.getAttribute("target-id") || "",
        title: panelTitle(panel),
    });
    return true;
}

function transcriptSegmentElements(container) {
    if (!container) return [];
    const semanticSelectors = [
        "transcript-segment-view-model",
        "ytd-transcript-segment-renderer",
        "yt-transcript-segment-renderer",
    ].join(", ");
    const semanticRows = Array.from(container.querySelectorAll(semanticSelectors));
    const candidates = semanticRows.length
        ? semanticRows
        // 未知の modern DOM だけに限定した後方互換フォールバック。
        // `class*='transcript-segment'` は Polymer の scope class を持つ外側ラッパーまで
        // 一致し、実際の全字幕行を捨てるため使用しない。
        : Array.from(container.querySelectorAll("[class*='TranscriptSegmentViewModelHost']"));
    return candidates.filter((segment, index, all) =>
        !all.some((other, otherIndex) => otherIndex !== index && other.contains(segment))
    );
}

function timestampFromSegment(segment) {
    const timestampNode =
        segment.querySelector(".segment-timestamp") ||
        segment.querySelector("[class*='TranscriptSegmentViewModelTimestamp']:not([class*='A11y'])") ||
        segment.querySelector("[class*='TranscriptSegmentViewModelTimestamp']") ||
        segment.querySelector("[class*='timestamp']");
    const candidates = [
        timestampNode && timestampNode.getAttribute("aria-label"),
        timestampNode && timestampNode.textContent,
        segment.getAttribute("aria-label"),
        segment.innerText,
    ];
    for (const value of candidates) {
        const match = String(value || "").match(/(?:^|\s)(\d{1,2}:\d{2}(?::\d{2})?)(?:\s|$)/);
        if (match) return match[1];
    }
    return "";
}

function textFromSegment(segment, timestamp) {
    const preferred =
        segment.querySelector(".segment-text") ||
        segment.querySelector("[class*='TimelineItemViewModelContentItems']") ||
        segment.querySelector("[class*='TranscriptSegmentViewModelText']") ||
        segment.querySelector("[class*='ytAttributedStringHost']") ||
        segment.querySelector("yt-formatted-string");
    const raw = String((preferred && preferred.innerText) || segment.innerText || segment.textContent || "")
        .split("\n")
        .map((line) => line.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .filter((line) => line !== timestamp && !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(line));
    // modern DOM は可視時刻と a11y 時刻を重複して持つことがある。
    while (timestamp && raw.length && raw[0].startsWith(timestamp)) {
        raw[0] = raw[0].slice(timestamp.length).trim();
        if (!raw[0]) raw.shift();
    }
    return raw.join(" ").replace(/\s+/g, " ").trim();
}

function transcriptSegmentsFromDom() {
    const container = transcriptViewHost() || transcriptPanelContainer();
    const segments = transcriptSegmentElements(container);
    const lines = [];
    for (const segment of segments) {
        const timestamp = timestampFromSegment(segment);
        const text = textFromSegment(segment, timestamp);
        if (text) {
            lines.push(timestamp ? `[${timestamp}] ${text}` : text);
        }
    }
    // YouTube の class 変更やラッパー誤認に備え、パネル本文からも独立に抽出する。
    // 構造化抽出が部分的な場合は、より多くの時刻付き行を得た方を採用する。
    const panelLines = transcriptTextFromPanel(container);
    return panelLines.length > lines.length ? panelLines : lines;
}

// パネルが読込中（スピナー表示）かどうか。
function panelIsLoading(panel) {
    return !!(panel && panel.querySelector(
        "tp-yt-paper-spinner[active], yt-content-loading-renderer, [class*='loading']:not([hidden])"
    ));
}

// modern transcript view など要素名不明の場合の汎用抽出。
// パネルの innerText から「タイムスタンプ + テキスト」の行だけを取り出す。
function transcriptTextFromPanel(root) {
    const container = root || transcriptViewHost() || transcriptPanelContainer();
    if (!container) return [];
    const raw = (container.innerText || "").split("\n").map((s) => s.trim()).filter(Boolean);
    const lines = [];
    for (let i = 0; i < raw.length; i++) {
        const line = raw[i];
        if (/^(文字起こし|Transcript|字幕|言語|Language|自動翻訳|チャプター|Chapters)/.test(line)) continue;
        const tsAlone = line.match(/^(\d{1,2}:\d{2}(?::\d{2})?)$/);
        const tsInline = line.match(/^(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/);
        if (tsAlone) {
            const text = (raw[i + 1] || "").trim();
            if (text && !/^\d{1,2}:\d{2}/.test(text)) {
                lines.push(`[${tsAlone[1]}] ${text}`);
                i++;
            }
        } else if (tsInline) {
            lines.push(`[${tsInline[1]}] ${tsInline[2]}`);
        }
    }
    return lines;
}

// 失敗診断: 文字起こしパネル配下のカスタム要素タグ/セグメント系クラスを収集し、
// modern view の実構造（未知のセグメント要素名）を特定する。
function transcriptPanelProbe() {
    const host = transcriptViewHost();
    const panel = transcriptPanelContainer();
    const probeRoot = host || panel;
    if (!probeRoot) return { found: false, panels: transcriptPanelDiagnostics() };
    const tags = {};
    const classes = {};
    probeRoot.querySelectorAll("*").forEach((el) => {
        const tag = el.tagName.toLowerCase();
        if (tag.includes("-")) tags[tag] = (tags[tag] || 0) + 1;
        (el.getAttribute("class") || "").split(/\s+/).forEach((c) => {
            if (c && /segment|transcript|cue|line/i.test(c)) classes[c] = (classes[c] || 0) + 1;
        });
    });
    return {
        found: true,
        targetId: panel && panel.getAttribute("target-id") || "",
        visibility: panel && panel.getAttribute("visibility") || "",
        title: panelTitle(panel),
        hostTag: host && host.tagName.toLowerCase() || "",
        hostDataTargetId: host && host.getAttribute("data-target-id") || "",
        textLen: (probeRoot.innerText || "").length,
        customTags: Object.entries(tags).sort((a, b) => b[1] - a[1]).slice(0, 15),
        segClasses: Object.entries(classes).sort((a, b) => b[1] - a[1]).slice(0, 15),
        panels: transcriptPanelDiagnostics(),
    };
}

function visibleButtons() {
    return Array.from(document.querySelectorAll("button, yt-button-shape button, tp-yt-paper-button, a"))
        .filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
        });
}

function elementLabel(el) {
    return [
        el.textContent || "",
        el.getAttribute("aria-label") || "",
        el.getAttribute("title") || "",
    ].join(" ").replace(/\s+/g, " ").trim();
}

function buttonLabelSamples(pattern, limit = 12) {
    return visibleButtons()
        .map(elementLabel)
        .filter((label) => label && (!pattern || pattern.test(label)))
        .slice(0, limit);
}

// mobile YouTube の実DOMを実装前に比較するための軽量診断。
// 字幕本文、Cookie、アカウント情報は収集せず、要素の有無と件数だけを記録する。
function mobilePageProbe() {
    const selectorCounts = {};
    const selectors = [
        "ytm-watch",
        "ytm-watch-metadata",
        "ytm-slim-video-metadata-section",
        "ytm-expandable-video-description-body-renderer",
        "ytm-engagement-panel",
        "ytm-transcript-renderer",
        "transcript-segment-view-model",
        "yt-transcript-segment-renderer",
        "ytd-transcript-segment-renderer",
        "[data-target-id*='transcript' i]",
        "[target-id*='transcript' i]",
    ];
    for (const selector of selectors) {
        selectorCounts[selector] = document.querySelectorAll(selector).length;
    }

    const video = document.querySelector("video");
    const visualViewport = window.visualViewport;
    return {
        hostname: location.hostname,
        pathname: location.pathname,
        videoId: currentWatchVideoId() || "",
        language: document.documentElement.lang || "",
        userAgent: navigator.userAgent,
        viewport: {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            visualWidth: visualViewport ? Math.round(visualViewport.width) : null,
            visualHeight: visualViewport ? Math.round(visualViewport.height) : null,
            scale: visualViewport ? visualViewport.scale : null,
        },
        video: video ? {
            found: true,
            durationSeconds: Number.isFinite(video.duration) ? Math.round(video.duration) : null,
            paused: video.paused,
            readyState: video.readyState,
        } : { found: false },
        selectorCounts,
        transcriptButtonLabels: buttonLabelSamples(/文字起こし|transcript|字幕|captions?/i, 20),
        panelProbe: transcriptPanelProbe(),
    };
}

// 「文字起こしを表示 / Show transcript」ボタンを押す（aria-label とテキストの両方で判定）。
function findTranscriptButtonInDescription() {
    const section = document.querySelector("ytd-video-description-transcript-section-renderer");
    if (!section) return null;
    const buttons = Array.from(section.querySelectorAll("button, yt-button-shape button, ytd-button-renderer button"));
    return buttons.find((button) => /文字起こし|transcript/i.test(elementLabel(button))) || buttons[0] || null;
}

function clickShowTranscript(attempts) {
    const descriptionButton = findTranscriptButtonInDescription();
    if (descriptionButton) {
        // click() は非表示の説明欄内でも YouTube のハンドラを起動でき、
        // scrollIntoView や説明欄展開を行わずに済む。
        descriptionButton.click();
        attempts.push({ action: "click-transcript", method: "description-section", label: elementLabel(descriptionButton).slice(0, 120) });
        return true;
    }
    attempts.push({
        action: "click-transcript",
        reason: "button-not-found",
        samples: buttonLabelSamples(/文字起こし|transcript/i),
        visibleButtonSamples: buttonLabelSamples(null, 20),
    });
    return false;
}

// 「動画の関連情報」など、文字起こしがタブ切替になっているパネルで
// 「文字起こし」タブを選択する（チャプター等が初期選択のため）。
function clickTranscriptTab(attempts) {
    const panel = transcriptPanelContainer();
    if (!panel) return false;
    const tabs = Array.from(panel.querySelectorAll(
        "[role='tab'], yt-tab-shape, tp-yt-paper-tab, .yt-tab-shape-wiz__tab, " +
        "yt-chip-cloud-chip-renderer, tp-yt-paper-chip"
    )).filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    });
    const tab = tabs.find((el) => {
        const label = (el.getAttribute("aria-label") || "") + " " + (el.textContent || "");
        return /文字起こし|transcript/i.test(label);
    });
    if (tab) {
        tab.click();
        if (attempts) attempts.push({ action: "click-transcript-tab", label: elementLabel(tab).slice(0, 80) });
        return true;
    }
    if (attempts) attempts.push({ action: "click-transcript-tab", reason: "tab-not-found" });
    return false;
}

function cancelTranscriptAttempt(reason = "cancelled") {
    transcriptAttemptGeneration++;
    if (activeTranscriptAttempt && activeTranscriptAttempt.controller) {
        activeTranscriptAttempt.controller.abort(reason);
    }
    activeTranscriptAttempt = null;
}

function renderedWatchVideoId() {
    // SPA遷移中は非表示の旧watch要素が残る場合がある。画面に対応する要素を
    // 優先し、旧動画IDを現在の描画状態と誤認しない。
    const flexy = document.querySelector("ytd-watch-flexy:not([hidden])[video-id]") ||
        document.querySelector("ytd-watch-flexy[video-id]");
    return flexy ? flexy.getAttribute("video-id") || "" : "";
}

function transcriptRouteFailure(expectedVideoId) {
    if (isMobile) return "unsupported-mobile-dom";
    if (location.pathname.startsWith("/shorts/")) return "unsupported-shorts-dom";
    if (location.pathname !== "/watch") return "unsupported-page";
    const urlVideoId = currentWatchVideoId() || "";
    if (!urlVideoId || (expectedVideoId && urlVideoId !== expectedVideoId)) return "navigation-changed";
    const renderedVideoId = renderedWatchVideoId();
    if (renderedVideoId && renderedVideoId !== urlVideoId) return "watch-page-not-ready";
    return "";
}

// 広告再生中は <video> の duration と player の video_id が広告側へ切り替わる。
// この状態で文字起こしボタンを押すと、YouTube が非表示の空パネルを残し、
// 広告終了後も programmatic click を受け付けなくなることがある。
function youtubePlaybackState(expectedVideoId) {
    const player = document.querySelector("#movie_player, .html5-video-player");
    let playerVideoId = "";
    try {
        const data = player && typeof player.getVideoData === "function"
            ? player.getVideoData()
            : null;
        playerVideoId = String(data && (data.video_id || data.videoId) || "");
    } catch (_) {}
    const classList = player && player.classList;
    const adClassActive = !!(classList && (
        classList.contains("ad-showing") || classList.contains("ad-interrupting")
    ));
    const playerVideoMismatch = !!(
        expectedVideoId && playerVideoId && playerVideoId !== expectedVideoId
    );
    const video = document.querySelector("video");
    return {
        adActive: adClassActive || playerVideoMismatch,
        adClassActive,
        playerVideoId,
        playerVideoMismatch,
        videoReadyState: video ? video.readyState : 0,
        durationSeconds: video && Number.isFinite(video.duration) && video.duration > 0
            ? Math.round(video.duration)
            : null,
    };
}

// 通常動画では短い安定確認だけを行い、広告中は広告終了と本編への切替を待つ。
// SPA 遷移時は AbortSignal により即座に終了する。
function waitForStableMainVideo(expectedVideoId, signal, onPhase) {
    return new Promise((resolve) => {
        const startedAt = Date.now();
        let stableSince = 0;
        let sawAdvertisement = false;
        let phaseNotified = false;
        let interval = 0;
        let timeout = 0;
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            window.clearInterval(interval);
            window.clearTimeout(timeout);
            signal.removeEventListener("abort", onAbort);
            resolve(result);
        };
        const onAbort = () => finish({ ok: false, reason: "navigation-changed", sawAdvertisement });
        const evaluate = () => {
            if (signal.aborted) return onAbort();
            const routeFailure = transcriptRouteFailure(expectedVideoId);
            if (routeFailure && routeFailure !== "watch-page-not-ready") {
                return finish({ ok: false, reason: routeFailure, sawAdvertisement });
            }
            const state = youtubePlaybackState(expectedVideoId);
            if (state.adActive || routeFailure === "watch-page-not-ready" || state.videoReadyState < 1) {
                stableSince = 0;
                if (state.adActive) {
                    sawAdvertisement = true;
                    if (!phaseNotified) {
                        phaseNotified = true;
                        if (onPhase) onPhase("waiting-for-ad", state);
                    }
                }
                return;
            }
            if (!stableSince) stableSince = Date.now();
            if (Date.now() - stableSince >= MAIN_VIDEO_STABLE_MS) {
                if (phaseNotified && onPhase) onPhase("main-video-ready", state);
                finish({
                    ok: true,
                    sawAdvertisement,
                    waitedMs: Date.now() - startedAt,
                    state,
                });
            }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        interval = window.setInterval(evaluate, 150);
        timeout = window.setTimeout(() => finish({
            ok: false,
            reason: "ad-wait-timeout",
            sawAdvertisement,
            waitedMs: Date.now() - startedAt,
            state: youtubePlaybackState(expectedVideoId),
        }), AD_WAIT_TIMEOUT_MS);
        evaluate();
    });
}

function cachedTranscriptForVideo(videoId) {
    const cached = transcriptCacheByVideoId.get(videoId);
    if (!cached || !cached.text) return null;
    const lines = cached.text.split("\n").filter(Boolean);
    const quality = transcriptQuality(lines);
    return quality.complete ? { ...cached, lines, quality } : null;
}

function rememberTranscript(videoId, result) {
    if (!videoId || !result || !result.ok || !result.text) return;
    transcriptCacheByVideoId.delete(videoId);
    transcriptCacheByVideoId.set(videoId, {
        text: result.text,
        lineCount: result.lineCount || result.text.split("\n").filter(Boolean).length,
    });
    while (transcriptCacheByVideoId.size > 5) {
        transcriptCacheByVideoId.delete(transcriptCacheByVideoId.keys().next().value);
    }
}

function waitForDomCondition(check, timeoutMs, signal) {
    return new Promise((resolve) => {
        let settled = false;
        let observer = null;
        let timeout = 0;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            if (observer) observer.disconnect();
            if (timeout) clearTimeout(timeout);
            signal.removeEventListener("abort", onAbort);
            resolve(value);
        };
        const evaluate = () => {
            if (signal.aborted) return finish(null);
            const value = check();
            if (value) finish(value);
        };
        const onAbort = () => finish(null);
        signal.addEventListener("abort", onAbort, { once: true });
        observer = new MutationObserver(evaluate);
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["video-id", "visibility"] });
        timeout = setTimeout(() => finish(null), timeoutMs);
        evaluate();
    });
}

function transcriptUnavailableInPanel(panel) {
    if (!panel || panelIsLoading(panel)) return false;
    const text = (panel.innerText || "").replace(/\s+/g, " ");
    return /字幕を利用できません|文字起こしを利用できません|Transcript (?:is )?unavailable|No transcript/i.test(text);
}

function transcriptTimestampSeconds(timestamp) {
    const parts = String(timestamp || "").split(":").map(Number);
    if (!parts.length || parts.some((part) => !Number.isFinite(part))) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return null;
}

function transcriptQuality(lines) {
    const normalizedLines = Array.isArray(lines) ? lines.filter(Boolean) : [];
    const textLength = normalizedLines.join("\n").length;
    const timestamps = normalizedLines
        .map((line) => {
            const match = line.match(/^\[(\d{1,2}:\d{2}(?::\d{2})?)\]/);
            return match ? transcriptTimestampSeconds(match[1]) : null;
        })
        .filter((seconds) => Number.isFinite(seconds));
    const lastTimestampSeconds = timestamps.length ? Math.max(...timestamps) : null;
    const video = document.querySelector("video");
    const durationSeconds = video && Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : null;
    const minLineCount = durationSeconds == null ? 5 :
        (durationSeconds <= 30 ? 1 : durationSeconds <= 60 ? 2 : durationSeconds <= 180 ? 4 : 8);
    const minTextLength = durationSeconds == null ? 80 :
        (durationSeconds <= 30 ? 8 : durationSeconds <= 60 ? 20 : durationSeconds <= 180 ? 60 : 120);
    const coverage = durationSeconds && lastTimestampSeconds != null
        ? Math.min(1, lastTimestampSeconds / durationSeconds)
        : null;
    const coverageComplete = durationSeconds == null
        ? timestamps.length >= minLineCount
        : durationSeconds <= 45 ||
            (lastTimestampSeconds != null && (
                lastTimestampSeconds >= durationSeconds * 0.7 ||
                durationSeconds - lastTimestampSeconds <= 45
            ));
    return {
        complete: normalizedLines.length >= minLineCount && textLength >= minTextLength && coverageComplete,
        lineCount: normalizedLines.length,
        textLength,
        timestampCount: timestamps.length,
        lastTimestampSeconds,
        durationSeconds: durationSeconds == null ? null : Math.round(durationSeconds),
        coverage: coverage == null ? null : Math.round(coverage * 1000) / 1000,
        minLineCount,
        minTextLength,
    };
}

function transcriptLineSignature(lines) {
    if (!lines.length) return "0";
    return `${lines.length}:${lines.join("\n").length}:${lines[lines.length - 1]}`;
}

function waitForTranscriptResult(expectedVideoId, timeoutMs, signal, attempts) {
    return new Promise((resolve) => {
        const startedAt = Date.now();
        let settled = false;
        let observer = null;
        let timeout = 0;
        let stableTimer = 0;
        let lastSignature = "";
        let stableSince = 0;
        let transcriptTabClicked = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            if (observer) observer.disconnect();
            if (timeout) clearTimeout(timeout);
            if (stableTimer) clearTimeout(stableTimer);
            signal.removeEventListener("abort", onAbort);
            resolve(result);
        };
        const succeedIfStable = () => {
            stableTimer = 0;
            const lines = transcriptSegmentsFromDom();
            const quality = transcriptQuality(lines);
            const signature = transcriptLineSignature(lines);
            const observedMs = Date.now() - startedAt;
            const stableMs = stableSince ? Date.now() - stableSince : 0;
            if (quality.complete && signature === lastSignature &&
                observedMs >= TRANSCRIPT_MIN_OBSERVE_MS && stableMs >= TRANSCRIPT_STABLE_MS) {
                finish({ ok: true, lines, quality, observedMs });
                return;
            }
            if (!settled && quality.complete) {
                const remainingMs = Math.max(
                    50,
                    TRANSCRIPT_MIN_OBSERVE_MS - observedMs,
                    TRANSCRIPT_STABLE_MS - stableMs
                );
                stableTimer = setTimeout(succeedIfStable, remainingMs);
            }
        };
        const evaluate = () => {
            if (signal.aborted) return finish({ ok: false, reason: "navigation-changed" });
            const routeFailure = transcriptRouteFailure(expectedVideoId);
            if (routeFailure && routeFailure !== "watch-page-not-ready") {
                return finish({ ok: false, reason: routeFailure });
            }
            const lines = transcriptSegmentsFromDom();
            if (lines.length) {
                const quality = transcriptQuality(lines);
                const signature = transcriptLineSignature(lines);
                if (signature !== lastSignature) {
                    lastSignature = signature;
                    stableSince = Date.now();
                    if (stableTimer) clearTimeout(stableTimer);
                    stableTimer = 0;
                }
                if (quality.complete && !stableTimer) {
                    const observedMs = Date.now() - startedAt;
                    stableTimer = setTimeout(
                        succeedIfStable,
                        Math.max(50, TRANSCRIPT_MIN_OBSERVE_MS - observedMs, TRANSCRIPT_STABLE_MS)
                    );
                }
                return;
            }
            const panel = transcriptPanelContainer();
            if (panel && !transcriptTabClicked) {
                transcriptTabClicked = clickTranscriptTab(attempts);
            }
            if (transcriptUnavailableInPanel(panel)) {
                finish({ ok: false, reason: "transcript-unavailable" });
            }
        };
        const onAbort = () => finish({ ok: false, reason: "navigation-changed" });
        signal.addEventListener("abort", onAbort, { once: true });
        observer = new MutationObserver(evaluate);
        observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["video-id", "visibility", "active"] });
        timeout = setTimeout(() => {
            const panel = transcriptPanelContainer();
            const lines = transcriptSegmentsFromDom();
            const quality = transcriptQuality(lines);
            const segmentCount = transcriptSegmentElements(transcriptViewHost() || panel).length;
            finish({
                ok: false,
                reason: panelIsLoading(panel) ? "transcript-spinner-timeout" :
                    (lines.length ? "transcript-partial-timeout" :
                        (segmentCount ? "transcript-segments-unparsed" : "transcript-dom-timeout")),
                segmentCount,
                quality,
                observedMs: Date.now() - startedAt,
            });
        }, timeoutMs);
        evaluate();
    });
}

async function runTranscriptAttempt(expectedVideoId, generation, signal, onPhase) {
    const attempts = [];
    const startedScrollY = window.scrollY;
    let openedTranscriptPanel = false;

    // 成功、読込失敗、時間切れのいずれでも、自動取得で開いた関連情報を閉じる。
    // ユーザーが既に開いていたパネルは所有しないため、勝手に閉じない。
    const finish = (result) => {
        if (openedTranscriptPanel) {
            result.transcriptPanelHidden = hideTranscriptRelatedPanel(result.ok ? "transcript-read" : "transcript-failed");
        }
        return result;
    };

    let routeFailure = transcriptRouteFailure(expectedVideoId);
    if (routeFailure === "watch-page-not-ready") {
        await waitForDomCondition(
            () => transcriptRouteFailure(expectedVideoId) !== "watch-page-not-ready",
            TRANSCRIPT_BUTTON_WAIT_MS,
            signal
        );
        routeFailure = transcriptRouteFailure(expectedVideoId);
    }
    if (signal.aborted || generation !== transcriptAttemptGeneration) routeFailure = "navigation-changed";
    if (routeFailure) {
        return finish({
            ok: false,
            reason: routeFailure,
            attempts,
            scrollDelta: window.scrollY - startedScrollY,
            pageProbe: routeFailure === "unsupported-mobile-dom" ? mobilePageProbe() : null,
        });
    }

    const playbackReady = await waitForStableMainVideo(expectedVideoId, signal, onPhase);
    if (!playbackReady.ok || signal.aborted || generation !== transcriptAttemptGeneration) {
        return finish({
            ok: false,
            reason: playbackReady.reason || "navigation-changed",
            attempts,
            scrollDelta: window.scrollY - startedScrollY,
            playbackState: playbackReady.state || youtubePlaybackState(expectedVideoId),
        });
    }
    if (playbackReady.sawAdvertisement) {
        attempts.push({
            action: "wait-for-ad-end",
            waitedMs: playbackReady.waitedMs,
            playerVideoId: playbackReady.state && playbackReady.state.playerVideoId || "",
        });
        // pauseOnWatchOpen は広告ではなく本編へ適用する。
        await enforceInitialPause(expectedVideoId);
    }

    const cached = cachedTranscriptForVideo(expectedVideoId);
    if (cached) {
        return finish({
            ok: true,
            text: cached.text,
            lineCount: cached.lineCount,
            source: "transcript-memory-cache",
            attempts,
            quality: cached.quality,
            scrollDelta: window.scrollY - startedScrollY,
        });
    }

    let lines = transcriptSegmentsFromDom();
    const existingQuality = transcriptQuality(lines);
    if (existingQuality.complete) {
        return finish({ ok: true, text: lines.join("\n"), lineCount: lines.length, source: "transcript-dom-existing", attempts, quality: existingQuality, scrollDelta: window.scrollY - startedScrollY });
    }
    if (lines.length) {
        attempts.push({ action: "wait-existing-transcript", quality: existingQuality });
        const existingResult = await waitForTranscriptResult(
            expectedVideoId,
            TRANSCRIPT_CONTENT_WAIT_MS,
            signal,
            attempts
        );
        if (existingResult.ok) {
            lines = existingResult.lines;
            return finish({ ok: true, text: lines.join("\n"), lineCount: lines.length, source: "transcript-dom-existing-completed", attempts, quality: existingResult.quality, scrollDelta: window.scrollY - startedScrollY });
        }
        return finish({
            ok: false,
            reason: existingResult.reason || "transcript-partial-timeout",
            lineCount: existingQuality.lineCount,
            attempts,
            quality: existingResult.quality || existingQuality,
            segmentCount: existingResult.segmentCount || 0,
            scrollDelta: window.scrollY - startedScrollY,
            panelProbe: transcriptPanelProbe(),
        });
    }

    let button = findTranscriptButtonInDescription();
    if (!button) {
        button = await waitForDomCondition(findTranscriptButtonInDescription, TRANSCRIPT_BUTTON_WAIT_MS, signal);
    }
    if (signal.aborted || generation !== transcriptAttemptGeneration) {
        return finish({ ok: false, reason: "navigation-changed", attempts, scrollDelta: window.scrollY - startedScrollY });
    }
    if (!button || !clickShowTranscript(attempts)) {
        return finish({
            ok: false,
            reason: "transcript-button-not-found",
            attempts,
            scrollDelta: window.scrollY - startedScrollY,
            panelProbe: transcriptPanelProbe(),
        });
    }
    openedTranscriptPanel = true;

    const result = await waitForTranscriptResult(expectedVideoId, TRANSCRIPT_CONTENT_WAIT_MS, signal, attempts);
    if (result.ok) {
        lines = result.lines;
        return finish({ ok: true, text: lines.join("\n"), lineCount: lines.length, source: "transcript-dom-opened", attempts, quality: result.quality, scrollDelta: window.scrollY - startedScrollY });
    }
    return finish({
        ok: false,
        reason: result.reason || "transcript-dom-empty",
        lineCount: result.quality ? result.quality.lineCount : 0,
        attempts,
        quality: result.quality || null,
        segmentCount: result.segmentCount || transcriptSegmentElements(transcriptViewHost() || transcriptPanelContainer()).length,
        scrollDelta: window.scrollY - startedScrollY,
        engagementPanels: Array.from(document.querySelectorAll("ytd-engagement-panel-section-list-renderer"))
            .map((p) => p.getAttribute("target-id") || "?"),
        panelProbe: transcriptPanelProbe(),
    });
}

// 同じ動画の同時要求は共有し、SPA 遷移または別動画の要求で即座に中断する。
function fetchTranscriptFromPageDom(expectedVideoId = currentWatchVideoId() || "", onPhase = null) {
    if (activeTranscriptAttempt && activeTranscriptAttempt.videoId === expectedVideoId) {
        return activeTranscriptAttempt.promise;
    }
    cancelTranscriptAttempt("superseded");
    const generation = transcriptAttemptGeneration;
    const controller = new AbortController();
    const promise = runTranscriptAttempt(expectedVideoId, generation, controller.signal, onPhase)
        .then((result) => {
            if (currentWatchVideoId() === expectedVideoId) rememberTranscript(expectedVideoId, result);
            return result;
        })
        .finally(() => {
            if (activeTranscriptAttempt && activeTranscriptAttempt.generation === generation) {
                activeTranscriptAttempt = null;
            }
        });
    activeTranscriptAttempt = { videoId: expectedVideoId, generation, controller, promise };
    return promise;
}

function logEvent(event, details = {}) {
    const videoId = details.videoId || currentWatchVideoId() || "";
    try {
        browser.runtime.sendMessage({
            type: "addLog",
            entry: {
                source: "content",
                event,
                videoId,
                url: location.href,
                details: {
                    contentBuild: DEV_BUILD,
                    path: location.pathname,
                    ...details,
                },
            },
        }).catch(() => {});
    } catch (_) {}
}

async function scheduleMobilePageProbe() {
    if (!isMobile || location.pathname !== "/watch") return;
    const settings = await loadPageSettings();
    if (!settings.debugMode) return;

    const videoId = currentWatchVideoId() || "";
    const probeKey = `${location.href}|${videoId}`;
    if (lastMobilePageProbeKey === probeKey) return;
    lastMobilePageProbeKey = probeKey;

    // SPA 遷移直後の未完成DOMを避けつつ、ページ操作やスクロールは行わない。
    window.setTimeout(() => {
        if (location.pathname !== "/watch" || currentWatchVideoId() !== videoId) return;
        logEvent("mobile-page-probe", {
            videoId,
            probe: mobilePageProbe(),
        });
    }, 1200);
}

// Safari が拡張の通信を返さない場合でも、操作列を永久に無効にしない。
// タイムアウトは送信済みの Gemini 処理を取り消さないため、自動再送は行わない。
function withDeadline(promise, timeoutMs, stage) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            const error = new Error(`${stage}の応答待ちがタイムアウトしました。ページを再読み込みして再試行してください。`);
            error.errorKind = "timeout";
            reject(error);
        }, timeoutMs);
        Promise.resolve(promise).then(resolve, reject).finally(() => clearTimeout(timer));
    });
}

function sendSummaryMessage(message, timeoutMs = 15000) {
    return withDeadline(browser.runtime.sendMessage(message), timeoutMs, "拡張機能との通信");
}

// 生成途中のJSON（例: `{"summary":"途中まで`）を、閉じていない文字列・配列・
// オブジェクトを補って読める形にする。読めない末尾は区切り（, { [）まで戻して捨てる。
function parsePartialSummaryJson(text) {
    const source = String(text || "");
    let cut = source.length;
    for (let attempt = 0; attempt < 40 && cut > 0; attempt++) {
        const candidate = closePartialJson(source.slice(0, cut));
        if (candidate) {
            try {
                const data = JSON.parse(candidate);
                if (data && typeof data === "object" && !Array.isArray(data)) return data;
            } catch (_) { /* さらに手前の区切りまで戻す */ }
        }
        const previous = Math.max(
            source.lastIndexOf(",", cut - 1),
            source.lastIndexOf("{", cut - 1),
            source.lastIndexOf("[", cut - 1),
        );
        if (previous < 0 || previous >= cut) break;
        // `{`・`[`は残し、`,`は捨てて直前の要素で閉じる。
        cut = source[previous] === "," ? previous : previous + 1;
    }
    return null;
}

function closePartialJson(fragment) {
    const stack = [];
    let inString = false;
    let escaped = false;
    for (const char of fragment) {
        if (inString) {
            if (escaped) escaped = false;
            else if (char === "\\") escaped = true;
            else if (char === '"') inString = false;
            continue;
        }
        if (char === '"') inString = true;
        else if (char === "{" || char === "[") stack.push(char);
        else if (char === "}" || char === "]") stack.pop();
    }
    let result = fragment;
    if (inString) {
        // 途中のエスケープ（\ や \u12）は捨ててから文字列を閉じる。
        result = result.replace(/\\(u[0-9a-fA-F]{0,3})?$/, "") + '"';
    }
    result = result.replace(/\s+$/, "");
    if (/[,:]$/.test(result)) result = result.endsWith(":") ? `${result}null` : result.slice(0, -1);
    for (let i = stack.length - 1; i >= 0; i--) result += stack[i] === "{" ? "}" : "]";
    return result;
}

// 生成途中の要約を、完成時と同じ書式で表示する。操作ボタンは完了まで無効のまま。
function showPanelPartial(ctx, partialText) {
    if (!ctx || ctx.videoId !== currentWatchVideoId()) return;
    const data = parsePartialSummaryJson(partialText);
    if (!data) return;
    const bodyHtml = renderSummaryHtml(data, ctx.videoId) +
        `<p class="youyaku-muted youyaku-streaming">生成中…</p>`;
    if (!isMobile && !isIOSDevice) {
        renderDesktopPanel(ctx, bodyHtml, true);
        return;
    }
    const panel = ensurePanel();
    panel.dataset.videoId = ctx.videoId;
    panel.style.display = "flex";
    positionPanel(panel, ctx.button);
    panel.innerHTML = `
        ${panelHeaderHtml(ctx)}
        <div class="youyaku-body">${bodyHtml}</div>
    `;
    attachPanelActions(panel, ctx, "", { loading: true });
}

async function pollSummaryJob(jobId, videoId, ctx) {
    const deadline = Date.now() + 480000;
    let shownPartial = "";
    while (Date.now() < deadline) {
        // 途中経過を表示し始めたら、文字が増えていく様子が分かる間隔で問い合わせる。
        await delay(shownPartial ? 700 : 1000);
        if (currentWatchVideoId() !== videoId) return { ok: false, errorKind: "cancelled" };
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const response = await sendSummaryMessage({ type: "getSummaryJob", jobId }, Math.min(15000, remaining));
        if (!response) {
            return { ok: false, errorKind: "unknown", error: "background returned no job response", contentBuild: DEV_BUILD };
        }
        if (response.errorKind !== "pending") {
            return response;
        }
        if (ctx && response.partialText && response.partialText !== shownPartial) {
            shownPartial = response.partialText;
            showPanelPartial(ctx, shownPartial);
        }
    }
    return { ok: false, errorKind: "timeout", error: "要約処理の待機上限（8分）に達しました。", contentBuild: DEV_BUILD };
}

async function resolvePendingResponse(response, videoId, ctx) {
    if (response && response.errorKind === "pending" && response.jobId) {
        return await pollSummaryJob(response.jobId, videoId, ctx);
    }
    return response;
}

async function requestSummary(button, videoId) {
    if (button.classList.contains("is-busy")) return;
    logEvent("summary-button-click", { videoId, title: currentVideoTitle() });
    // 200ms 以内に進捗表示（同期的に即時切替）。
    button.classList.add("is-busy");
    button.disabled = true;
    const originalLabel = button.textContent;
    const originalAriaLabel = button.getAttribute("aria-label");
    setSummaryButtonTask(button, "字幕取得中");
    const [settings] = await Promise.all([loadPageSettings(), loadSummaryHeadings()]);
    const compressionRatio = normalizeCompressionRatio(settings.compressionRatio);
    const ctx = {
        button,
        videoId,
        title: currentVideoTitle(),
        transcript: "",
        currentResponse: null,
        compressionRatio,
    };
    showPanelLoading(ctx, "字幕取得中");

    const payload = {
        type: "summarize",
        videoId,
        url: canonicalWatchUrl(videoId),
        title: ctx.title,
        compressionRatio,
    };

    // watch ページ上ではこの content script 自身が文字起こしを取得し payload に載せる。
    let response;
    try {
        const dom = await fetchTranscriptFromPageDom(videoId, (phase, playbackState) => {
            if (currentWatchVideoId() !== videoId) return;
            const task = phase === "waiting-for-ad" ? "広告終了待ち" : "字幕取得中";
            setSummaryButtonTask(button, task);
            showPanelLoading(ctx, task);
            logEvent("transcript-phase", { videoId, phase, playbackState });
        });
        logEvent("inline-transcript", { videoId, ok: !!(dom && dom.ok), lineCount: (dom && dom.lineCount) || 0, reason: (dom && dom.reason) || "", source: (dom && dom.source) || "", quality: (dom && dom.quality) || null, segmentCount: (dom && dom.segmentCount) || 0, scrollDelta: (dom && dom.scrollDelta) || 0, engagementPanels: (dom && dom.engagementPanels) || [], attempts: (dom && dom.attempts) || [], panelProbe: (dom && dom.panelProbe) || null, pageProbe: (dom && dom.pageProbe) || null, playbackState: (dom && dom.playbackState) || null });
        if (!dom || !dom.ok || !dom.text) {
            response = {
                ok: false,
                errorKind: "caption-unavailable",
                error: "この動画では字幕を取得できませんでした。YouTube の文字起こしが利用できる動画で再試行してください。",
                captionStatus: dom || { reason: "transcript-no-response" },
            };
        } else {
            payload.transcript = dom.text;
            payload.transcriptStatus = { reason: "", source: dom.source || "transcript-dom", lineCount: dom.lineCount || 0, quality: dom.quality || null };
            ctx.transcript = dom.text;
            setSummaryButtonTask(button, "要約作成中");
            showPanelLoading(ctx, "要約作成中");
        }
    } catch (err) {
        logEvent("inline-transcript-error", { videoId, error: String(err) });
        response = { ok: false, errorKind: "caption-unavailable", error: "字幕取得中にエラーが発生しました。", captionStatus: { reason: String(err) } };
    }

    try {
        if (!response) {
            logEvent("summary-request", { videoId, hasTranscript: !!payload.transcript });
            response = await sendSummaryMessage(payload);
            response = await resolvePendingResponse(response, videoId, ctx);
            logEvent("summary-response", { videoId, ok: !!(response && response.ok), errorKind: response && response.errorKind, cached: !!(response && response.cached) });
        }
    } catch (err) {
        logEvent("summary-exception", { videoId, error: String(err) });
        response = { ok: false, error: String(err), errorKind: err.errorKind || "unknown" };
    } finally {
        button.classList.remove("is-busy");
        button.disabled = false;
        setWatchButtonLabel(button, originalLabel || SUMMARY_BUTTON_LABEL);
        if (originalAriaLabel) button.setAttribute("aria-label", originalAriaLabel);
        else button.removeAttribute("aria-label");
    }

    ctx.transcript = payload.transcript || ctx.transcript || "";
    if (currentWatchVideoId() !== videoId) return;
    showPanel(response, ctx);
}

// ---- 結果パネル --------------------------------------------------------------

function ensurePanel() {
    let panel = summaryPanel || document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement("div");
    summaryPanel = panel;
    panel.id = PANEL_ID;
    panel.setAttribute("role", isMobile || isIOSDevice ? "dialog" : "region");
    panel.setAttribute("aria-label", "YouYakuTube");
    // デスクトップは挿入先が現れるまで切り離して保持し、動画へ重ねない。
    if (isMobile || isIOSDevice) document.body.appendChild(panel);

    // パネル外クリックで閉じる。
    document.addEventListener("click", (e) => {
        if (panel.classList.contains("is-inline")) return;
        const eventPath = typeof e.composedPath === "function" ? e.composedPath() : [];
        const summaryButton = e.target && typeof e.target.closest === "function"
            ? e.target.closest(`#${WATCH_BUTTON_ID}`)
            : null;
        if (!eventPath.includes(panel) && !panel.contains(e.target) && !summaryButton) {
            panel.style.display = "none";
        }
    });
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !panel.classList.contains("is-inline")) panel.style.display = "none";
    });
    panel.addEventListener("click", (event) => {
        const timestampLink = event.target.closest("a.youyaku-timestamp");
        if (!timestampLink) return;
        event.preventDefault();
        const seconds = Number(timestampLink.dataset.seconds);
        const videoId = timestampLink.dataset.videoId || currentWatchVideoId();
        if (!Number.isFinite(seconds) || seconds < 0 || !videoId) return;
        playVideoAtTimestamp(videoId, seconds);
    });

    const scheduleViewportSync = () => {
        if (panel.style.display === "none" || panel.classList.contains("is-inline")) return;
        if (panelViewportFrame) cancelAnimationFrame(panelViewportFrame);
        panelViewportFrame = requestAnimationFrame(() => {
            panelViewportFrame = 0;
            positionPanel(panel, panelAnchorButton);
        });
    };
    window.addEventListener("resize", scheduleViewportSync, { passive: true });
    if (window.visualViewport) {
        window.visualViewport.addEventListener("resize", scheduleViewportSync, { passive: true });
        window.visualViewport.addEventListener("scroll", scheduleViewportSync, { passive: true });
    }
    return panel;
}

function stopPanelMountObserver() {
    if (panelMountObserver) panelMountObserver.disconnect();
    panelMountRoots = [];
    if (panelMountFrame) cancelAnimationFrame(panelMountFrame);
    panelMountFrame = 0;
}

function mountInlinePanel() {
    const panel = summaryPanel;
    if (!panel || isMobile || isIOSDevice) return;
    const videoId = currentWatchVideoId();
    // 遷移直後の古い説明欄に、新しい動画の結果を差し込まない。
    const watch = document.querySelector("ytd-watch-flexy:not([hidden])");
    if (!videoId || panel.dataset.videoId !== videoId || watch?.getAttribute("video-id") !== videoId) return;
    const primary = watch.querySelector("#primary-inner") || watch.querySelector("#primary");
    const metadata = primary?.querySelector("ytd-watch-metadata");
    // 現行YouTubeは説明欄とコメントを別々の.boxで包む。#below直下へ
    // 配置してその二つの間に挟む。旧構造ではprimary直下を使う。
    // コメントが未読込・無効でも、説明欄を目印に表示できる。
    const parent = primary?.querySelector("#below") || primary;
    const directChild = (element) => {
        if (!parent?.contains(element)) return null;
        while (element && element.parentElement !== parent) element = element.parentElement;
        return element;
    };
    const anchor = directChild(metadata);
    if (parent) {
        const next = anchor ? anchor.nextSibling : directChild(parent.querySelector("ytd-comments, #comments"));
        if (next !== panel && (panel.parentElement !== parent || (anchor && panel.previousSibling !== anchor))) {
            parent.insertBefore(panel, next);
        }
    }
    // コメント本文や動画フレームは監視せず、配置先までの祖先の直下だけを
    // 監視する。説明欄やprimary全体の差し替えでも同じパネルを再配置する。
    const roots = [];
    for (let node = parent || watch; node; node = node.parentElement) {
        roots.push(node);
        if (node === watch) break;
    }
    if (roots.length === panelMountRoots.length && roots.every((node, i) => node === panelMountRoots[i])) return;
    stopPanelMountObserver();
    panelMountRoots = roots;
    if (!panelMountObserver) panelMountObserver = new MutationObserver(() => {
        if (panelMountFrame) return;
        panelMountFrame = requestAnimationFrame(() => {
            panelMountFrame = 0;
            mountInlinePanel();
        });
    });
    for (const root of roots) panelMountObserver.observe(root, { childList: true });
}

function positionPanel(panel, button) {
    panelAnchorButton = button || panelAnchorButton;
    if (isMobile || isIOSDevice) {
        const viewport = window.visualViewport;
        const viewportLeft = viewport ? viewport.offsetLeft : 0;
        const viewportTop = viewport ? viewport.offsetTop : 0;
        const viewportWidth = viewport ? viewport.width : document.documentElement.clientWidth;
        const viewportHeight = viewport ? viewport.height : document.documentElement.clientHeight;
        const edge = 8;
        const width = Math.min(760, Math.max(1, viewportWidth - edge * 2));
        const height = Math.min(840, Math.max(1, viewportHeight - edge * 2));

        panel.classList.add("is-sheet");
        panel.style.left = `${Math.round(viewportLeft + viewportWidth / 2)}px`;
        panel.style.top = `${Math.round(viewportTop + edge)}px`;
        panel.style.bottom = "auto";
        panel.style.width = `${Math.round(width)}px`;
        panel.style.height = `${Math.round(height)}px`;
        panel.style.maxHeight = `${Math.round(height)}px`;
        panel.style.transform = "translateX(-50%)";
        return;
    }

    panel.classList.add("is-inline");
    mountInlinePanel();
}

function logPanelGeometry(panel, reason) {
    if (!debugModeEnabled()) return;
    requestAnimationFrame(() => {
        if (!panel || panel.style.display === "none") return;
        const body = panel.querySelector(".youyaku-body");
        const rect = panel.getBoundingClientRect();
        const viewport = window.visualViewport;
        logEvent("summary-panel-geometry", {
            reason,
            isMobile,
            isIOSDevice,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            documentClientWidth: document.documentElement.clientWidth,
            documentClientHeight: document.documentElement.clientHeight,
            visualViewport: viewport ? {
                width: Math.round(viewport.width),
                height: Math.round(viewport.height),
                offsetLeft: Math.round(viewport.offsetLeft),
                offsetTop: Math.round(viewport.offsetTop),
                scale: viewport.scale,
            } : null,
            panel: {
                left: Math.round(rect.left),
                top: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
                bottom: Math.round(rect.bottom),
            },
            body: body ? {
                clientHeight: body.clientHeight,
                scrollHeight: body.scrollHeight,
                scrollTop: Math.round(body.scrollTop),
                remainingScroll: Math.max(0, Math.round(body.scrollHeight - body.scrollTop - body.clientHeight)),
            } : null,
        });
    });
}

function escapeHtml(s) {
    return String(s == null ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// 見出しの正本は prompts/default-summary.md の書式（background が読む）。
// 読み込めない間は見出しを空にせず、項目名だけの最小の見出しを使う。
let summaryHeadings = { summary: "Summary", keyPoints: "Points", conclusion: "Conclusion" };
let summaryHeadingsLoaded = null;

// 要約の開始を止めないよう、待つのは最大1.5秒まで（取れなければ前回の見出しで描画する）。
function loadSummaryHeadings() {
    return Promise.race([requestSummaryHeadings(), new Promise((resolve) => setTimeout(resolve, 1500))]);
}

function requestSummaryHeadings() {
    if (!summaryHeadingsLoaded) {
        summaryHeadingsLoaded = browser.runtime.sendMessage({ type: "getSettingsDefaults" })
            .then((response) => {
                if (response && response.ok && response.summaryHeadings) summaryHeadings = response.summaryHeadings;
                else summaryHeadingsLoaded = null;
            }, () => { summaryHeadingsLoaded = null; });
    }
    return summaryHeadingsLoaded;
}

function normalizedOtherConclusions(data) {
    return Array.isArray(data && data.other_conclusions)
        ? data.other_conclusions.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())
        : [];
}

function renderSummaryHtml(data, videoId) {
    let html = "";
    if (data.summary) {
        html += `<h4>${escapeHtml(summaryHeadings.summary)}</h4><p>${escapeHtml(data.summary)}</p>`;
    }
    const keyPoints = normalizedKeyPoints(data);
    if (keyPoints.length) {
        html += `<h4>${escapeHtml(summaryHeadings.keyPoints)}</h4><ul>`;
        for (const item of keyPoints) {
            const seconds = transcriptTimestampSeconds(item.timestamp);
            const timestampLink = item.timestamp && Number.isFinite(seconds)
                ? `<a class="youyaku-timestamp" href="${escapeHtml(canonicalWatchUrl(videoId))}&amp;t=${seconds}s" data-video-id="${escapeHtml(videoId)}" data-seconds="${seconds}">${escapeHtml(item.timestamp)}</a> `
                : "";
            const title = item.title ? `<strong class="youyaku-point-title">${escapeHtml(item.title)}</strong>：` : "";
            html += `<li>${timestampLink}${title}${escapeHtml(item.point)}</li>`;
        }
        html += `</ul>`;
    }
    const otherConclusions = normalizedOtherConclusions(data);
    if (data.conclusion || otherConclusions.length) {
        html += `<h4>${escapeHtml(summaryHeadings.conclusion)}</h4>`;
        if (data.conclusion) html += `<p><strong>${escapeHtml(data.conclusion)}</strong></p>`;
        if (otherConclusions.length) {
            html += `<ul class="youyaku-other-conclusions">${otherConclusions.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
        }
    }
    if (data.source_mode && debugModeEnabled()) {
        html += `<p class="youyaku-muted">source: ${escapeHtml(data.source_mode)}</p>`;
    }
    return html;
}

function normalizedKeyPoints(data) {
    const points = [];
    if (Array.isArray(data && data.key_points)) {
        for (const item of data.key_points) {
            if (typeof item === "string" && item.trim()) {
                points.push({ timestamp: "", point: item.trim() });
                continue;
            }
            if (!item || typeof item !== "object") continue;
            const point = String(item.point || item.text || item.reason || "").trim();
            if (!point) continue;
            points.push({
                timestamp: String(item.timestamp || "").trim(),
                title: String(item.title || "").trim(),
                point,
            });
        }
    }
    // 旧キャッシュ形式も独立セクションには戻さず、重要ポイントへ統合して表示する。
    if (Array.isArray(data && data.watch_sections)) {
        for (const section of data.watch_sections) {
            if (!section || typeof section !== "object") continue;
            const point = String(section.point || section.reason || "").trim();
            if (!point) continue;
            points.push({
                timestamp: String(section.timestamp || "").trim(),
                point,
            });
        }
    }
    return points;
}

function summaryPlainText(data, fallback) {
    if (!data || typeof data !== "object") return fallback || "";
    const lines = [];
    if (data.summary) lines.push(summaryHeadings.summary, String(data.summary));
    const keyPoints = normalizedKeyPoints(data);
    if (keyPoints.length) {
        lines.push("", summaryHeadings.keyPoints,
            ...keyPoints.map((item) =>
                `・${item.timestamp ? `${item.timestamp} ` : ""}${item.title ? `${item.title}：` : ""}${item.point}`.trim()));
    }
    const otherConclusions = normalizedOtherConclusions(data);
    if (data.conclusion || otherConclusions.length) {
        lines.push("", summaryHeadings.conclusion);
        if (data.conclusion) lines.push(String(data.conclusion));
        lines.push(...otherConclusions.map((item) => `・${item}`));
    }
    return lines.join("\n").trim() || fallback || "";
}

// ---- 動画についての質問（チャット） ------------------------------------------
// 要約が完了した後だけ、要約パネルの末尾に出す。会話はこのページを開いている間だけ
// メモリーに持ち（保存しない）、別の動画へ移ると消す。

const CHAT_MAX_QUESTION_CHARS = 1000;
const CHAT_MAX_SUGGESTIONS = 5;
const CHAT_TIMESTAMP_PATTERN = /(^|[^\d:])(\d{1,2}:\d{2}(?::\d{2})?)(?![\d:])/g;
let chatState = null;

function normalizedSuggestedQuestions(data) {
    if (!Array.isArray(data && data.suggested_questions)) return [];
    return data.suggested_questions
        .filter((item) => typeof item === "string" && item.trim())
        .map((item) => Array.from(item.trim()).slice(0, 120).join(""))
        .slice(0, CHAT_MAX_SUGGESTIONS);
}

// 質問の候補のボタン。文字はエスケープしてから組み立てる。
function renderSuggestedQuestionsHtml(questions) {
    if (!questions.length) return "";
    return `<div class="youyaku-chat-suggestions" role="group" aria-label="質問の候補">` +
        questions.map((question) =>
            `<button type="button" class="youyaku-chat-chip" data-question="${escapeHtml(question)}">${escapeHtml(question)}</button>`).join("") +
        `</div>`;
}

// 1行の中の太字（**…**）と時刻（m:ss / h:mm:ss）。入力は先に全体をエスケープする。
function chatInlineHtml(raw, videoId) {
    const html = escapeHtml(raw).replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
    return html.replace(CHAT_TIMESTAMP_PATTERN, (match, prefix, stamp) => {
        const parts = stamp.split(":").map(Number);
        const seconds = parts.slice(1).every((part) => part < 60) ? transcriptTimestampSeconds(stamp) : null;
        if (!Number.isFinite(seconds)) return match;
        return `${prefix}<a class="youyaku-timestamp" href="${escapeHtml(canonicalWatchUrl(videoId))}&amp;t=${seconds}s" ` +
            `data-video-id="${escapeHtml(videoId)}" data-seconds="${seconds}">${stamp}</a>`;
    });
}

// チャット回答の簡易 Markdown（太字・箇条書き・段落）を HTML にする。
// 入力は HTML として解釈させず、すべてエスケープしてからタグを足す。
function renderChatAnswerHtml(text, videoId) {
    const out = [];
    let paragraph = [];
    let list = null;
    const flushParagraph = () => {
        if (paragraph.length) out.push(`<p>${paragraph.join("<br>")}</p>`);
        paragraph = [];
    };
    const flushList = () => {
        if (list) out.push(`<${list.tag}>${list.items.map((item) => `<li>${item}</li>`).join("")}</${list.tag}>`);
        list = null;
    };
    for (const rawLine of String(text || "").replace(/\r\n?/g, "\n").split("\n")) {
        const line = rawLine.trim();
        if (!line) {
            flushParagraph();
            flushList();
            continue;
        }
        const bullet = /^(?:[-*]\s+|[•・]\s*)(.+)$/.exec(line);
        const numbered = /^\d{1,2}[.)]\s+(.+)$/.exec(line);
        const heading = /^#{1,6}\s+(.+)$/.exec(line);
        const item = bullet || numbered;
        if (item) {
            flushParagraph();
            const tag = numbered ? "ol" : "ul";
            if (list && list.tag !== tag) flushList();
            if (!list) list = { tag, items: [] };
            list.items.push(chatInlineHtml(item[1], videoId));
        } else if (heading) {
            flushParagraph();
            flushList();
            out.push(`<p><strong>${chatInlineHtml(heading[1], videoId)}</strong></p>`);
        } else {
            flushList();
            paragraph.push(chatInlineHtml(line, videoId));
        }
    }
    flushParagraph();
    flushList();
    return out.join("");
}

function chatErrorText(response) {
    const kind = response && response.errorKind;
    const name = providerDisplayName(response);
    if (kind === "no-api-key") return `${name} API キーが未設定です。ツールバーの YouYakuTube アイコンから設定してください。`;
    if (kind === "rate-limit") return `${name} のレート制限に達しました。しばらくしてからもう一度お試しください。`;
    if (kind === "network") return "ネットワークに接続できませんでした。接続を確認してもう一度お試しください。";
    const detail = response && response.error ? String(response.error) : "不明なエラー";
    return `回答を取得できませんでした: ${detail}`;
}

function chatMessageHtml(message, videoId) {
    const classes = ["youyaku-chat-msg", message.role === "user" ? "is-user" : "is-assistant"];
    if (message.pending) classes.push("is-pending");
    if (message.error) classes.push("is-error");
    const body = message.role === "user" || message.error
        ? escapeHtml(message.content)
        : renderChatAnswerHtml(message.content, videoId);
    return `<div class="${classes.join(" ")}">${body}</div>`;
}

function chatSection() {
    return summaryPanel ? summaryPanel.querySelector(".youyaku-chat") : null;
}

// 発言の増減があれば全体を、途中経過だけなら最後の吹き出しだけを描き直す。
function refreshChatUi(state, options = {}) {
    const section = chatSection();
    if (!section || state !== chatState) return;
    const log = section.querySelector(".youyaku-chat-log");
    const bubbles = log.querySelectorAll(".youyaku-chat-msg");
    if (options.lastOnly && bubbles.length === state.messages.length && bubbles.length) {
        bubbles[bubbles.length - 1].outerHTML = chatMessageHtml(state.messages[state.messages.length - 1], state.videoId);
    } else {
        log.innerHTML = state.messages.map((message) => chatMessageHtml(message, state.videoId)).join("");
    }
    for (const control of section.querySelectorAll(".youyaku-chat-chip, .youyaku-chat-send")) control.disabled = state.busy;
    if (options.scroll) {
        const last = log.lastElementChild;
        if (last && typeof last.scrollIntoView === "function") last.scrollIntoView({ block: "nearest" });
    }
}

async function pollChatJob(first, state, onPartial) {
    if (!(first && first.errorKind === "pending" && first.jobId)) return first;
    const deadline = Date.now() + 330000;
    let shown = "";
    while (Date.now() < deadline) {
        await delay(shown ? 500 : 700);
        if (chatState !== state || currentWatchVideoId() !== state.videoId) return { ok: false, errorKind: "cancelled" };
        const response = await sendSummaryMessage({ type: "getSummaryJob", jobId: first.jobId }, Math.min(15000, deadline - Date.now()));
        if (!response) return { ok: false, errorKind: "unknown", error: "background returned no job response" };
        if (response.errorKind !== "pending") return response;
        if (response.partialText && response.partialText !== shown) {
            shown = response.partialText;
            onPartial(shown);
        }
    }
    return { ok: false, errorKind: "timeout", error: "回答の待機上限（5分）に達しました。" };
}

async function sendChatQuestion(ctx, question) {
    const text = Array.from(String(question || "").trim()).slice(0, CHAT_MAX_QUESTION_CHARS).join("");
    const state = chatState;
    if (!text || !ctx || !ctx.transcript || !state || state.videoId !== ctx.videoId ||
        ctx.videoId !== currentWatchVideoId() || state.busy) return;
    state.busy = true;
    state.draft = "";
    const input = chatSection() && chatSection().querySelector(".youyaku-chat-input");
    if (input) input.value = "";
    state.messages.push({ role: "user", content: text }, { role: "assistant", content: "", pending: true });
    const answer = state.messages[state.messages.length - 1];
    const asked = state.messages[state.messages.length - 2];
    refreshChatUi(state, { scroll: true });
    // 回答できなかった組は、次の質問の文脈に含めない。
    const history = state.messages.slice(0, -1)
        .filter((message) => !message.skip && message.content)
        .map(({ role, content }) => ({ role, content }));
    const startedAt = Date.now();
    let response;
    try {
        logEvent("chat-request", { videoId: ctx.videoId, messageCount: history.length, questionLength: Array.from(text).length });
        const first = await sendSummaryMessage({
            type: "chat",
            videoId: ctx.videoId,
            url: canonicalWatchUrl(ctx.videoId),
            title: ctx.title || currentVideoTitle(),
            summary: ctx.currentPlainForCopy || "",
            transcript: ctx.transcript,
            messages: history,
        });
        response = await pollChatJob(first, state, (partial) => {
            answer.content = partial;
            refreshChatUi(state, { lastOnly: true });
        });
    } catch (err) {
        response = { ok: false, errorKind: err && err.errorKind || "unknown", error: String(err) };
    }
    if (chatState !== state) return; // 別の動画へ移った
    logEvent("chat-response", { videoId: ctx.videoId, ok: !!(response && response.ok), errorKind: response && response.errorKind, totalMs: Date.now() - startedAt, answerLength: response && response.ok ? Array.from(String(response.text || "")).length : 0 });
    answer.pending = false;
    if (response && response.ok && typeof response.text === "string" && response.text.trim()) {
        answer.content = response.text;
    } else if (response && response.errorKind === "cancelled") {
        state.messages.splice(state.messages.indexOf(asked), 2);
    } else {
        answer.error = true;
        answer.content = chatErrorText(response);
        answer.skip = true;
        asked.skip = true;
    }
    state.busy = false;
    refreshChatUi(state);
}

function mountChat(panel, ctx, data) {
    const body = panel.querySelector(".youyaku-body");
    if (!body || !ctx || !ctx.videoId) return;
    for (const old of body.querySelectorAll(".youyaku-chat")) old.remove();
    if (!chatState || chatState.videoId !== ctx.videoId) chatState = { videoId: ctx.videoId, messages: [], busy: false, draft: "" };
    const state = chatState;
    const section = document.createElement("section");
    section.className = "youyaku-chat";
    section.setAttribute("aria-label", "この動画について質問");
    section.innerHTML = `<h4>この動画について質問</h4>` +
        renderSuggestedQuestionsHtml(normalizedSuggestedQuestions(data)) +
        `<div class="youyaku-chat-log" role="log" aria-live="polite"></div>` +
        `<form class="youyaku-chat-form"><textarea class="youyaku-chat-input" rows="2" maxlength="${CHAT_MAX_QUESTION_CHARS}" ` +
        `placeholder="動画について質問（Enterで送信、Shift+Enterで改行）" aria-label="動画についての質問"></textarea>` +
        `<button type="submit" class="youyaku-chat-send">送信</button></form>`;
    body.appendChild(section);
    const input = section.querySelector(".youyaku-chat-input");
    input.value = state.draft || "";
    input.addEventListener("input", () => { state.draft = input.value; });
    // YouTube の再生・音量などのキー操作へ文字入力を渡さない。
    for (const type of ["keydown", "keyup", "keypress"]) input.addEventListener(type, (event) => event.stopPropagation());
    input.addEventListener("keydown", (event) => {
        // IME の変換確定の Enter（isComposing / keyCode 229）では送らない。
        if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        void sendChatQuestion(ctx, input.value);
    });
    section.querySelector(".youyaku-chat-form").addEventListener("submit", (event) => {
        event.preventDefault();
        void sendChatQuestion(ctx, input.value);
    });
    section.querySelector(".youyaku-chat-suggestions")?.addEventListener("click", (event) => {
        const chip = event.target.closest(".youyaku-chat-chip");
        if (chip && !chip.disabled) void sendChatQuestion(ctx, chip.dataset.question);
    });
    refreshChatUi(state);
}

function panelHeaderHtml(ctx) {
    const version = debugModeEnabled()
        ? `<p class="youyaku-version">${escapeHtml(DEV_BUILD)}</p>`
        : "";
    const ratio = normalizeCompressionRatio(ctx && ctx.compressionRatio);
    return `
        <div class="youyaku-header">
            <div class="youyaku-title-block">
                <div class="youyaku-brand-title">
                    <img class="youyaku-panel-logo" src="${escapeHtml(extensionAssetUrl(BRAND_LOGO_PATH))}" alt="" aria-hidden="true">
                    <h3>YouYakuTube</h3>
                </div>
                ${version}
            </div>
            <label class="youyaku-compression-control" title="字幕文字数 ÷ 要約文字数">
                <span>圧縮率</span>
                <input class="youyaku-compression" type="number" min="${MIN_COMPRESSION_RATIO}" max="${MAX_COMPRESSION_RATIO}" step="1" inputmode="numeric" value="${ratio}" aria-label="要約の圧縮率">
                <span>倍</span>
            </label>
            <button class="youyaku-regenerate" type="button">再生成</button>
            <button class="youyaku-back" type="button">戻る</button>
            <button class="youyaku-copy" type="button">コピー</button>
            <button class="youyaku-close" type="button" aria-label="閉じる">&times;</button>
        </div>
    `;
}

function desktopPanelHeaderHtml(videoId) {
    const playback = (action, icon, title) => iconButton(icon, title, `data-playback-action="${action}"`);
    return `<div id="youyaku-watch-toolbar" class="youyaku-header youyaku-unified-header" role="group" aria-label="YouYakuTube 操作">
        <button id="${WATCH_BUTTON_ID}" type="button" data-video-id="${escapeHtml(videoId)}" aria-label="要約を作成・表示" title="要約を作成・表示" aria-controls="youyaku-summary-body" aria-expanded="true">
            <img class="youyaku-watch-logo" src="${escapeHtml(extensionAssetUrl(BRAND_LOGO_PATH))}" alt="" aria-hidden="true"><span>YouYakuTube</span>
        </button>
        <div class="youyaku-header-status" role="status" aria-live="polite">
            <span class="youyaku-speed-status">${controlIcon("speed-normal")}<span class="youyaku-speed-value">速度: —</span></span>
            <span class="youyaku-volume-status">音量: —</span><span class="youyaku-ratio-status">圧縮率: 5</span>
            <span class="youyaku-task-status"></span>
        </div>
        ${playback("play-toggle", "play", "再生")}
        ${playback("volume-up", "volume-up", "音量を1%上げる")}
        ${playback("volume-down", "volume-down", "音量を1%下げる")}
        ${playback("speed-up", "speed-up", "再生速度を0.1倍上げる")}
        ${playback("speed-normal", "speed-normal", "再生速度を1倍に戻す")}
        ${playback("speed-down", "speed-down", "再生速度を0.1倍下げる")}
        ${iconButton("pin", "動画画面を固定", 'data-panel-action="pin" aria-pressed="false"')}
        ${iconButton("compression-up", "圧縮率を1上げる（要約を短くする）", 'data-panel-action="compression-up"')}
        ${iconButton("compression-down", "圧縮率を1下げる（要約を長くする）", 'data-panel-action="compression-down"')}
        ${iconButton("regenerate", "再生成", 'data-panel-action="regenerate"')}
        ${iconButton("copy", "コピー", 'data-panel-action="copy"')}
        ${iconButton("back", "前のページへ戻る", 'data-panel-action="back"')}
        ${iconButton("close", "要約本文を閉じる", 'data-panel-action="close" aria-controls="youyaku-summary-body" aria-expanded="true"')}
    </div>`;
}

function setPanelCollapsed(collapsed) {
    panelCollapsed = collapsed;
    const panel = summaryPanel;
    if (!panel) return;
    panel.classList.toggle("is-collapsed", collapsed);
    const body = panel.querySelector(".youyaku-body");
    if (body) body.hidden = collapsed;
    for (const button of panel.querySelectorAll(`#${WATCH_BUTTON_ID}, .youyaku-close`)) {
        button.setAttribute("aria-expanded", String(!collapsed));
    }
    const close = panel.querySelector(".youyaku-close");
    if (close) {
        // 本文を閉じても再生操作を残す。再クリックでも本文を復帰できる。
        close.title = collapsed ? "要約本文を開く" : "要約本文を閉じる";
        close.setAttribute("aria-label", close.title);
    }
}

function updateDesktopPanelState() {
    if (!panelContext || !summaryPanel) return;
    const header = summaryPanel.querySelector(".youyaku-unified-header");
    if (!header) return;
    const ratio = normalizeCompressionRatio(panelContext.compressionRatio);
    header.querySelector(".youyaku-ratio-status").textContent = `圧縮率: ${ratio}`;
    header.querySelector(".youyaku-compression-up").disabled = panelLoading || ratio >= MAX_COMPRESSION_RATIO;
    header.querySelector(".youyaku-compression-down").disabled = panelLoading || ratio <= MIN_COMPRESSION_RATIO;
    header.querySelector(".youyaku-regenerate").disabled = panelLoading;
    header.querySelector(".youyaku-copy").disabled = panelLoading || !panelContext.currentPlainForCopy;
    playbackControls.attach(header.querySelector(`#${WATCH_BUTTON_ID}`));
}

function ensureDesktopPanel(videoId) {
    const panel = ensurePanel();
    if (panelContext?.videoId !== videoId || !panel.querySelector(".youyaku-unified-header")) {
        panelContext = { videoId, title: currentVideoTitle(), transcript: "", compressionRatio: normalizeCompressionRatio(cachedPageSettings?.compressionRatio) };
        panelLoading = false;
        panelCollapsed = false;
        panel.innerHTML = desktopPanelHeaderHtml(videoId) + '<div id="youyaku-summary-body" class="youyaku-body"><p class="youyaku-muted">YouYakuTubeをクリックすると要約を作成します。</p></div>';
        const brand = panel.querySelector(`#${WATCH_BUTTON_ID}`);
        panelContext.button = brand;
        brand.addEventListener("click", event => {
            event.preventDefault();
            event.stopPropagation();
            if (transcriptRouteFailure(videoId)) return;
            setPanelCollapsed(false);
            if (panelLoading || panelContext.currentResponse?.ok) return;
            automaticSummaryVideoId = videoId;
            void requestSummary(brand, videoId);
        });
        panel.querySelector(".youyaku-unified-header").addEventListener("click", async event => {
            const button = event.target.closest("[data-panel-action]");
            if (!button || button.disabled || panelContext?.videoId !== currentWatchVideoId()) return;
            const action = button.dataset.panelAction;
            if (action === "pin") return; // 動画固定の状態と保存はplaybackControlsが管理する。
            event.preventDefault();
            event.stopPropagation();
            if (action === "close") setPanelCollapsed(!panelCollapsed);
            else if (action === "back") {
                panel.style.display = "none";
                window.history.back();
            } else if (action.startsWith("compression-")) {
                const ratio = normalizeCompressionRatio(panelContext.compressionRatio + (action === "compression-up" ? 1 : -1));
                panelContext.compressionRatio = ratio;
                updateDesktopPanelState();
                // 増減は設定変更のみ。再生成ボタンを押した時に一回だけAPIへ送る。
                await browser.storage.local.set({ compressionRatio: ratio });
            } else if (action === "regenerate") {
                setPanelCollapsed(false);
                automaticSummaryVideoId = videoId;
                void requestSummaryRefresh(panelContext);
            } else if (action === "copy") {
                try {
                    await navigator.clipboard.writeText(panelContext.currentPlainForCopy || "");
                    button.title = "コピーしました";
                } catch (_) { button.title = "コピーできませんでした"; }
                button.setAttribute("aria-label", button.title);
                const status = panel.querySelector(".youyaku-task-status");
                status.textContent = button.title;
                window.setTimeout(() => {
                    button.title = "コピー";
                    button.setAttribute("aria-label", "コピー");
                    if (!panelLoading && status.isConnected) status.textContent = "";
                }, 1500);
            }
        });
    }
    panel.dataset.videoId = videoId;
    panel.style.display = "flex";
    positionPanel(panel, panelContext.button);
    updateDesktopPanelState();
    return panel;
}

function renderDesktopPanel(ctx, bodyHtml, loading) {
    if (ctx.videoId !== currentWatchVideoId()) return;
    const panel = ensureDesktopPanel(ctx.videoId);
    // ヘッダーは再描画せず、本文と状態だけを更新する。処理中のボタン参照、
    // キーボードフォーカス、動画操作のリスナーが失われるのを防ぐ。
    ctx.button = panel.querySelector(`#${WATCH_BUTTON_ID}`);
    ctx.compressionRatio = normalizeCompressionRatio(ctx.compressionRatio ?? panelContext?.compressionRatio);
    panelContext = ctx;
    panelLoading = loading;
    panel.querySelector(".youyaku-body").innerHTML = bodyHtml;
    setPanelCollapsed(panelCollapsed);
    let version = panel.querySelector(".youyaku-version");
    if (debugModeEnabled() && !version) {
        version = document.createElement("p");
        version.className = "youyaku-version";
        panel.querySelector(".youyaku-body").prepend(version);
    }
    if (version) version.textContent = DEV_BUILD;
    updateDesktopPanelState();
}

function attachPanelActions(panel, ctx, plainForCopy, options = {}) {
    panel.querySelector(".youyaku-close").addEventListener("click", () => {
        panel.style.display = "none";
    });

    const ratioInput = panel.querySelector(".youyaku-compression");
    const regenerateButton = panel.querySelector(".youyaku-regenerate");
    ratioInput.disabled = !!options.loading;
    regenerateButton.disabled = !!options.loading || !(ctx && ctx.transcript);
    const regenerate = async () => {
        const parsed = Number(ratioInput.value);
        if (!Number.isFinite(parsed) || parsed < MIN_COMPRESSION_RATIO || parsed > MAX_COMPRESSION_RATIO) {
            ratioInput.setCustomValidity(`${MIN_COMPRESSION_RATIO}〜${MAX_COMPRESSION_RATIO}倍で指定してください。`);
            ratioInput.reportValidity();
            return;
        }
        ratioInput.setCustomValidity("");
        const compressionRatio = normalizeCompressionRatio(parsed);
        ctx.compressionRatio = compressionRatio;
        // パネルで選んだ値を次の動画の既定値にもする。
        await browser.storage.local.set({ compressionRatio });
        requestSummaryRefresh(ctx, { compressionRatio });
    };
    regenerateButton.addEventListener("click", regenerate);
    ratioInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            regenerate();
        }
    });
    ratioInput.addEventListener("input", () => ratioInput.setCustomValidity(""));

    panel.querySelector(".youyaku-back").addEventListener("click", () => {
        panel.style.display = "none";
        window.history.back();
    });

    const copyButton = panel.querySelector(".youyaku-copy");
    copyButton.disabled = !plainForCopy || !!options.loading;
    copyButton.addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(plainForCopy);
            copyButton.textContent = "コピー済み";
        } catch (_) {
            copyButton.textContent = "コピー失敗";
        }
        window.setTimeout(() => { copyButton.textContent = "コピー"; }, 1200);
    });
}

function showPanelLoading(ctx, taskName) {
    if (ctx.videoId !== currentWatchVideoId()) return;
    injectStyles();
    if (!isMobile && !isIOSDevice) {
        renderDesktopPanel(ctx, `<p class="youyaku-muted">${escapeHtml(taskName)}…</p>`, true);
        setSummaryButtonTask(ctx.button, taskName);
        return;
    }
    const panel = ensurePanel();
    panel.dataset.videoId = ctx && ctx.videoId || currentWatchVideoId();
    panel.style.display = "flex";
    positionPanel(panel, ctx && ctx.button);
    panel.innerHTML = `
        ${panelHeaderHtml(ctx)}
        <div class="youyaku-body"><p class="youyaku-muted">${escapeHtml(taskName)}…</p></div>
    `;
    attachPanelActions(panel, ctx, "", { loading: true });
    logPanelGeometry(panel, "loading");
}

function showPanel(response, ctx) {
    if (ctx.videoId !== currentWatchVideoId()) return;
    logEvent("summary-panel-show", { videoId: ctx && ctx.videoId, ok: !!(response && response.ok), errorKind: response && response.errorKind });
    injectStyles();
    const panel = ensurePanel();
    panel.dataset.videoId = ctx.videoId;
    panel.style.display = "flex";
    positionPanel(panel, ctx.button);

    let bodyHtml = "";
    let plainForCopy = "";
    let summaryData = null;

    if (response && response.ok) {
        let data = null;
        try { data = JSON.parse(response.text); } catch (_) { data = null; }
        summaryData = data && typeof data === "object" ? data : {};
        if (data && typeof data === "object") {
            bodyHtml = renderSummaryHtml(data, ctx.videoId);
            plainForCopy = summaryPlainText(data, response.text);
            if (response.compression && response.compression.targetWasClamped && !debugModeEnabled()) {
                bodyHtml += `<p class="youyaku-muted">設定した圧縮率に対し、読みやすさを保つため要約の目標を ` +
                    `${escapeHtml(response.compression.targetCharacters)}文字に調整しました。</p>`;
            }
            if (debugModeEnabled() && response.compression) {
                const metrics = response.compression;
                const actualRatio = metrics.actualSummaryCharacters > 0
                    ? (metrics.sourceCharacters / metrics.actualSummaryCharacters).toFixed(1)
                    : "-";
                bodyHtml += `<p class="youyaku-muted">圧縮率: 設定 ${escapeHtml(metrics.compressionRatio)}倍 / ` +
                    `実測 ${escapeHtml(actualRatio)}倍 / 字幕 ${escapeHtml(metrics.sourceCharacters)}文字 / ` +
                    `要約 ${escapeHtml(metrics.actualSummaryCharacters)}文字</p>`;
            }
        } else {
            // JSON 解析不能時はプレーンテキスト表示（仕様準拠）。
            bodyHtml = `<p>${escapeHtml(response.text)}</p>`;
            plainForCopy = response.text || "";
        }
    } else {
        if (!response) {
            response = { ok: false, errorKind: "unknown", error: "background returned no response", contentBuild: DEV_BUILD };
        }
        const kind = response.errorKind || "unknown";
        bodyHtml = renderErrorHtml(kind, response);
    }

    ctx.currentResponse = response;
    ctx.currentPlainForCopy = plainForCopy;
    if (!isMobile && !isIOSDevice) {
        renderDesktopPanel(ctx, bodyHtml, false);
        setWatchButtonLabel(ctx.button, SUMMARY_BUTTON_LABEL);
        // 要約が完了した後だけ、質問欄を末尾に出す。
        if (summaryData) mountChat(panel, ctx, summaryData);
        logPanelGeometry(panel, "result");
        return;
    }
    panel.innerHTML = `
        ${panelHeaderHtml(ctx)}
        <div class="youyaku-body">${bodyHtml}</div>
    `;

    attachPanelActions(panel, ctx, plainForCopy);
    if (summaryData) mountChat(panel, ctx, summaryData);
    logPanelGeometry(panel, "result");
}

// エラー文に出すプロバイダー名。未知のIDはそのまま表示する。
function providerDisplayName(response) {
    const id = response && response.provider ? String(response.provider) : "gemini";
    return { gemini: "Gemini", claude: "Claude" }[id] || id;
}

function renderErrorHtml(kind, response) {
    const providerName = escapeHtml(providerDisplayName(response));
    switch (kind) {
        case "no-api-key":
            return `<p class="youyaku-error">${providerName} API キーが未設定です。</p>
                    <p class="youyaku-muted">ツールバーの YouYakuTube アイコンを開き、API キーを設定してください。</p>`;
        case "rate-limit":
            return `<p class="youyaku-error">${providerName} のレート制限に達しました。</p>
                    <p class="youyaku-muted">${response && response.retryAfter ? `約 ${escapeHtml(response.retryAfter)} 秒後に` : "しばらくしてから"}「再生成」で再試行してください。</p>`;
        case "daily-quota": {
            const resetDate = response && response.quotaResetAt ? new Date(response.quotaResetAt) : null;
            const resetText = resetDate && !Number.isNaN(resetDate.getTime())
                ? resetDate.toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })
                : "太平洋時間の午前0時以降";
            const modelName = response && response.model ? response.model : "gemini-3.5-flash-lite";
            return `<p class="youyaku-error">${escapeHtml(modelName)} の本日の無料枠を使い切りました。</p>
                    <p class="youyaku-muted">${escapeHtml(resetText)}に「再生成」で再試行してください。</p>`;
        }
        case "caption-unavailable": {
            const reason = response && response.captionStatus && response.captionStatus.reason;
            const partial = reason === "transcript-partial-timeout" || reason === "transcript-segments-unparsed";
            const adTimeout = reason === "ad-wait-timeout";
            return `<p class="youyaku-error">要約に必要な字幕を取得できませんでした。</p>
                    <p class="youyaku-muted">${adTimeout
                        ? "広告または本編の開始を3分間待ちました。ページを再読み込みして再試行してください。"
                        : partial
                        ? "文字起こしパネルは見つかりましたが、完全な字幕として読み取れませんでした。ページを再読み込みして再試行してください。"
                        : "YouTube の文字起こしが利用できる動画で、ページを再読み込みして再試行してください。"}</p>`;
        }
        case "timeout":
            return `<p class="youyaku-error">要約処理の応答がありません。</p>
                    <p class="youyaku-muted">${escapeHtml(response.error || "ページを再読み込みして再試行してください。")}</p>`;
        case "network":
            return `<p class="youyaku-error">ネットワークに接続できませんでした。</p>
                    <p class="youyaku-muted">接続を確認して「再生成」で再試行してください。</p>`;
        default: {
            const details = [];
            if (response && response.httpStatus) details.push(`HTTP ${response.httpStatus}`);
            if (response && response.error) details.push(response.error);
            if (response && response.raw && !details.length) details.push(response.raw);
            if (debugModeEnabled()) {
                if (response && response.contentBuild) details.push(response.contentBuild);
                if (response && response.nativeBuild) details.push(response.nativeBuild);
                if (response && response.backgroundBuild) details.push(response.backgroundBuild);
            }
            return `<p class="youyaku-error">要約を取得できませんでした。</p>
                    <p class="youyaku-muted">${escapeHtml(details.join(" / ") || "不明なエラー")}</p>`;
        }
    }
}

function playVideoAtTimestamp(videoId, seconds) {
    if (currentWatchVideoId() !== videoId) {
        location.href = `${canonicalWatchUrl(videoId)}&t=${Math.floor(seconds)}s`;
        return;
    }
    const video = document.querySelector("video");
    if (!video) return;
    userAllowedPlaybackVideoId = videoId;
    userPlayIntentUntil = Date.now() + 3000;
    video.currentTime = seconds;
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => {});
    }
}

async function requestSummaryRefresh(ctx, opts = {}) {
    const button = ctx.button;
    const originalLabel = button && button.textContent;
    const originalAriaLabel = button && button.getAttribute("aria-label");
    if (button) {
        button.classList.add("is-busy");
        button.disabled = true;
    }
    ctx.compressionRatio = normalizeCompressionRatio(
        opts.compressionRatio == null ? ctx.compressionRatio : opts.compressionRatio
    );
    await loadSummaryHeadings();
    const initialTask = ctx.transcript ? "要約作成中" : "字幕取得中";
    setSummaryButtonTask(button, initialTask);
    showPanelLoading(ctx, initialTask);
    let response;
    try {
        if (!ctx.transcript) {
            setSummaryButtonTask(button, "字幕取得中");
            const dom = await fetchTranscriptFromPageDom(ctx.videoId, (phase, playbackState) => {
                if (currentWatchVideoId() !== ctx.videoId) return;
                const task = phase === "waiting-for-ad" ? "広告終了待ち" : "字幕取得中";
                setSummaryButtonTask(button, task);
                showPanelLoading(ctx, task);
                logEvent("transcript-phase", { videoId: ctx.videoId, phase, playbackState });
            });
            if (!dom || !dom.ok || !dom.text) {
                response = {
                    ok: false,
                    errorKind: "caption-unavailable",
                    error: "この動画では字幕を取得できませんでした。",
                    captionStatus: dom || { reason: "transcript-no-response" },
                };
            } else {
                ctx.transcript = dom.text;
            }
        }
        if (response) {
            showPanel(response, ctx);
            return;
        }
        setSummaryButtonTask(button, "要約作成中");
        showPanelLoading(ctx, "要約作成中");
        response = await sendSummaryMessage({
            type: "summarize",
            videoId: ctx.videoId,
            url: canonicalWatchUrl(ctx.videoId),
            refresh: true,
            compressionRatio: ctx.compressionRatio,
            transcript: ctx.transcript || "",
            title: ctx.title || currentVideoTitle(),
        });
        response = await resolvePendingResponse(response, ctx.videoId, ctx);
    } catch (err) {
        response = { ok: false, error: String(err), errorKind: err.errorKind || "unknown" };
    } finally {
        if (button) {
            button.classList.remove("is-busy");
            button.disabled = false;
            setWatchButtonLabel(button, originalLabel || SUMMARY_BUTTON_LABEL);
            if (originalAriaLabel) button.setAttribute("aria-label", originalAriaLabel);
            else button.removeAttribute("aria-label");
        }
    }
    if (currentWatchVideoId() === ctx.videoId) {
        showPanel(response, ctx);
    }
}

function setSummaryButtonTask(button, taskName) {
    if (!button) return;
    setWatchButtonLabel(button, taskName);
    button.setAttribute("aria-label", taskName);
}

// ---- YouTube 動画ページ補助 --------------------------------------------------

function currentWatchVideoId() {
    if (location.pathname !== "/watch") return null;
    const id = new URL(location.href).searchParams.get("v");
    return id && /^[\w-]{11}$/.test(id) ? id : null;
}

function pauseCurrentVideo() {
    const video = document.querySelector("video");
    let pausedActivePlayback = false;
    if (video) {
        if (!video.paused) {
            video.pause();
            pausedActivePlayback = true;
        }
        video.autoplay = false;
        video.removeAttribute("autoplay");
    }
    return pausedActivePlayback;
}

function userRecentlyRequestedPlayback(videoId = currentWatchVideoId()) {
    return !!videoId &&
        userAllowedPlaybackVideoId === videoId &&
        Date.now() < userPlayIntentUntil;
}

function markUserPlaybackIntent(event) {
    const target = event.target;
    const canInspectTarget = target && typeof target.closest === "function";
    const inPlayer = canInspectTarget && (
        target.closest(".html5-video-player") ||
        target.closest("button.ytp-play-button") ||
        target.tagName === "VIDEO"
    );
    const key = event.type === "keydown" ? event.key : "";
    const editableTarget = canInspectTarget && target.closest("input, textarea, [contenteditable='true']");
    const isPlaybackKey = !editableTarget && [" ", "k", "K", "MediaPlayPause"].includes(key);
    if (!inPlayer && !isPlaybackKey) return;

    userPlayIntentUntil = Date.now() + 2500;
    const videoId = currentWatchVideoId();
    if (videoId) {
        userAllowedPlaybackVideoId = videoId;
        logEvent("user-playback-intent", { videoId });
    }
}

function clearInitialPauseTimers() {
    for (const timer of initialPauseTimers) window.clearTimeout(timer);
    initialPauseTimers.clear();
    if (postAdPauseTimer) window.clearTimeout(postAdPauseTimer);
    postAdPauseTimer = 0;
    scheduledPauseVideoId = "";
}

async function enforceInitialPause(videoId = currentWatchVideoId()) {
    if (!videoId || currentWatchVideoId() !== videoId) return;
    if (userAllowedPlaybackVideoId === videoId || userRecentlyRequestedPlayback(videoId)) return;
    const settings = await loadPageSettings();
    if (!settings.pauseOnWatchOpen) return;
    if (youtubePlaybackState(videoId).adActive) {
        // 広告を止めると自動要約も永続待機になるため、広告は再生させたまま
        // 本編へ切り替わった時点で一度だけ停止する。
        if (!postAdPauseTimer) {
            postAdPauseTimer = window.setTimeout(() => {
                postAdPauseTimer = 0;
                enforceInitialPause(videoId);
            }, 500);
        }
        return;
    }
    if (pauseCurrentVideo()) {
        logEvent("initial-autoplay-paused", { videoId });
    }
}

function scheduleInitialPause() {
    const videoId = currentWatchVideoId();
    if (!videoId) return;
    if (scheduledPauseVideoId === videoId) return;

    clearInitialPauseTimers();
    scheduledPauseVideoId = videoId;
    for (const waitMs of [0, 100, 300, 700, 1500, 3000, 5000]) {
        const timer = window.setTimeout(() => {
            initialPauseTimers.delete(timer);
            enforceInitialPause(videoId);
        }, waitMs);
        initialPauseTimers.add(timer);
    }
}

function installPlaybackListeners() {
    if (playbackListenersInstalled) return;
    playbackListenersInstalled = true;

    document.addEventListener("pointerdown", markUserPlaybackIntent, true);
    document.addEventListener("keydown", markUserPlaybackIntent, true);
    document.addEventListener("play", (event) => {
        const video = event.target;
        if (!video || video.tagName !== "VIDEO") return;
        const videoId = currentWatchVideoId();
        if (!videoId) return;
        enforceInitialPause(videoId);
    }, true);

    // document_start から設定を読み始め、YouTube の初回 play より先に停止準備を行う。
    loadPageSettings().then(scheduleInitialPause);
}

// watch ページへ要約ボタンを一つだけ置く。YouTube は SPA 遷移で DOM を再利用するため、
// URL の動画 ID と描画済みプレーヤーの動画 ID が一致した時だけ挿入する。
function injectWatchSummaryButton() {
    const existing = document.getElementById(WATCH_BUTTON_ID);
    if (location.pathname !== "/watch") {
        if (existing) (existing.closest("#youyaku-watch-toolbar") || existing).remove();
        return;
    }
    const videoId = currentWatchVideoId();
    if (!videoId) return;
    const renderedVideoId = renderedWatchVideoId();
    if (renderedVideoId && renderedVideoId !== videoId) {
        if (existing) (existing.closest("#youyaku-watch-toolbar") || existing).remove();
        return;
    }

    if (!isMobile && !isIOSDevice) {
        // 自動要約がオフでもヘッダーを常設し、再生・手動要約への入口を残す。
        if (!document.querySelector("ytd-watch-flexy:not([hidden]) ytd-watch-metadata")) return;
        ensureDesktopPanel(videoId);
        return;
    }

    if (existing) {
        existing.dataset.videoId = videoId;
        if (!existing.disabled && !existing.classList.contains("is-busy")) {
            setWatchButtonLabel(existing, SUMMARY_BUTTON_LABEL);
        }
        playbackControls.attach(existing);
        return;
    }

    const host =
        document.querySelector("ytd-watch-metadata #title") ||
        document.querySelector("#above-the-fold #title") ||
        document.querySelector("h1.ytd-watch-metadata");
    if (!host) return;

    const button = document.createElement("button");
    button.id = WATCH_BUTTON_ID;
    button.type = "button";
    button.dataset.videoId = videoId;
    setWatchButtonLabel(button, SUMMARY_BUTTON_LABEL);
    button.setAttribute("aria-label", "この動画を AI 要約");
    button.style.cssText =
        "margin:8px 0; padding:4px 2px; border:none; border-radius:0; display:inline-flex; align-items:center; gap:7px; " +
        "background:transparent; color:var(--yt-spec-text-primary, inherit); font:700 18px/1.2 system-ui,-apple-system,sans-serif; " +
        "cursor:pointer; min-height:40px;";
    button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const requestedVideoId = button.dataset.videoId || "";
        if (!requestedVideoId || transcriptRouteFailure(requestedVideoId)) return;
        automaticSummaryVideoId = requestedVideoId;
        requestSummary(button, requestedVideoId);
    });
    host.appendChild(button);
    playbackControls.attach(button);
    logEvent("watch-summary-button-inserted", { videoId });
}

async function maybeStartAutomaticSummary(expectedVideoId = currentWatchVideoId()) {
    if (!expectedVideoId || currentWatchVideoId() !== expectedVideoId) return;
    if (automaticSummaryVideoId === expectedVideoId) return;
    if (transcriptRouteFailure(expectedVideoId)) return;
    const settings = await loadPageSettings();
    if (!settings.autoSummarizeOnWatchOpen) return;
    const button = document.getElementById(WATCH_BUTTON_ID);
    if (!button || button.dataset.videoId !== expectedVideoId || button.disabled) return;
    automaticSummaryVideoId = expectedVideoId;
    logEvent("automatic-summary-start", { videoId: expectedVideoId });
    requestSummary(button, expectedVideoId);
}

function scheduleAutomaticSummary() {
    const videoId = currentWatchVideoId();
    if (!videoId) return;
    for (const waitMs of [0, 350, 900, 1800]) {
        window.setTimeout(() => maybeStartAutomaticSummary(videoId), waitMs);
    }
}

// ---- 起動と DOM 監視 ---------------------------------------------------------

// YouTube はページ全体を再読み込みせず、独自イベントで動画を切り替える。
// 全 DOM を監視すると表示速度を落とすため、ナビゲーションイベントだけを購読する。
function start() {
    injectStyles();
    playbackControls.start();

    let navigationGeneration = 0;
    let scheduledGeneration = -1;
    const navigationTimers = new Set();

    const clearNavigationTimers = () => {
        for (const timer of navigationTimers) window.clearTimeout(timer);
        navigationTimers.clear();
        scheduledGeneration = -1;
    };

    const convergeNavigation = (generation) => {
        if (generation !== navigationGeneration) return;
        // ボタン注入だけ成功してプレーヤー探索が一度も再実行されないと、操作列が
        // 永久に「動画を準備中」になる。必ず同じ試行で両方を収束させる。
        playbackControls.refresh();
        injectWatchSummaryButton();
        mountInlinePanel();
        void maybeStartAutomaticSummary(currentWatchVideoId());
    };

    const scheduleNavigationConvergence = () => {
        const generation = navigationGeneration;
        // page-data-updatedは同じ遷移中に複数回発生する。イベント時には即再確認するが、
        // 遅延試行列は世代ごとに一組だけ作り、タイマー増殖を防ぐ。
        convergeNavigation(generation);
        if (scheduledGeneration === generation) return;
        scheduledGeneration = generation;
        for (const waitMs of [100, 300, 700, 1200, 2000, 3500, 5500, 8000]) {
            const timer = window.setTimeout(() => {
                navigationTimers.delete(timer);
                convergeNavigation(generation);
            }, waitMs);
            navigationTimers.add(timer);
        }
    };

    const handleNavigationStart = () => {
        navigationGeneration++;
        clearNavigationTimers();
        playbackControls.reset();
        cancelTranscriptAttempt("youtube-navigation");
        clearInitialPauseTimers();
        lastMobilePageProbeKey = "";
        userAllowedPlaybackVideoId = "";
        userPlayIntentUntil = 0;
        automaticSummaryVideoId = "";
        stopPanelMountObserver();
        if (summaryPanel) {
            summaryPanel.style.display = "none";
            summaryPanel.dataset.videoId = "";
            if (summaryPanel.classList.contains("is-inline")) summaryPanel.remove();
        }
        panelContext = null;
        chatState = null;
        panelLoading = false;
        panelCollapsed = false;
        panelAnchorButton = null;
        const button = document.getElementById(WATCH_BUTTON_ID);
        if (button) (button.closest("#youyaku-watch-toolbar") || button).remove();
        window.setTimeout(scheduleInitialPause, 0);
    };

    const handleNavigationReady = () => {
        scheduleNavigationConvergence();
        scheduleInitialPause();
        scheduleMobilePageProbe();
    };

    scheduleNavigationConvergence();
    scheduleInitialPause();
    scheduleMobilePageProbe();
    // yt-navigate-finish 時点では URL と ytd-watch-flexy の video-id がずれることがある。
    // page-data-updated でも再確認し、両者が一致した場合だけボタンを注入する。
    window.addEventListener("yt-navigate-start", handleNavigationStart);
    window.addEventListener("yt-navigate-finish", handleNavigationReady);
    window.addEventListener("yt-page-data-updated", handleNavigationReady);
    window.addEventListener("popstate", () => {
        handleNavigationStart();
        handleNavigationReady();
    });
    window.addEventListener("pagehide", () => {
        clearNavigationTimers();
        stopPanelMountObserver();
    });
    window.addEventListener("pageshow", () => {
        navigationGeneration++;
        clearNavigationTimers();
        scheduleNavigationConvergence();
    });
}

// ---- 再生操作と上下分割表示 --------------------------------------------------
// 字幕取得から独立した状態を持たせ、速度操作が要約や再生開始を誘発しないようにする。
// 速度・音量ともに YouTube 自身の更新経路へ同期する。
// 音量を video だけへ書くと、スライダーと内部保存値が古いままになり元へ戻る。
const playbackControls = (() => {
    const TOOLBAR_ID = "youyaku-watch-toolbar";
    const OVERLAY_ID = "youyaku-playback-value-overlay";
    const SPLIT_CLASS = "youyaku-split-view";
    const FIXED_HOST_CLASS = "youyaku-fixed-player-host";
    // ライブ配信のチャットをYouTubeが画面右端へ固定表示している状態。
    const SIDE_CHAT_CLASS = "youyaku-split-side-chat";
    let fixedHost = null;
    let theaterSession = null;
    let splitPaused = false;
    let splitError = "";
    let settings = { ...PAGE_DEFAULTS };
    let video = null;
    let player = null;
    let watch = null;
    let watchObserver = null;
    let playerObserver = null;
    let videoId = "";
    let desiredSpeed = 1;
    let adWasActive = false;
    let frame = 0;
    let wheelAxis = "";
    let wheelTotal = 0;
    let wheelTime = 0;
    let lastAdjustment = 0;
    let splitActive = false;
    let pendingVolume = null;
    let volumeSyncRunning = false;
    let requestedVolume = null;
    let volumeSyncError = "";
    let pendingSpeed = null;
    let speedSyncRunning = false;
    let speedSyncError = "";
    let overlayTimer = 0;
    let observedSpeed = null;
    let observedVolume = null;
    const speedTimers = new Set();
    const PLAYER_SYNC_RETRY_WINDOW_MS = 8000;
    const PLAYER_SYNC_RETRY_INTERVAL_MS = 300;


    function normalizedSpeed(value) {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0
            ? Math.round(Math.min(4, Math.max(0.1, parsed)) * 10) / 10 : 1;
    }

    // マウスやトラックパッドが送るwheel値は機種ごとの差が大きい。
    // 感度を倍率として正規化し、異常な保存値で一度に暴走しないよう範囲を限定する。
    function normalizedWheelSensitivity(value, fallback) {
        const parsed = Number(value);
        return Number.isFinite(parsed)
            ? Math.round(Math.min(4, Math.max(0.25, parsed)) * 4) / 4
            : fallback;
    }

    function adActive() {
        return !!player && (player.classList.contains("ad-showing") || player.classList.contains("ad-interrupting"));
    }

    // プレーヤーの子要素に置くことで通常表示・シアター・固定・全画面の移動に追従する。
    // 連続操作では同じ要素の数値だけ更新し、最後の操作から数秒後に消す。
    function showValueOverlay(kind, value) {
        if (!player?.isConnected || !video || adActive() || videoId !== currentWatchVideoId()) return;
        let overlay = player.querySelector(`#${OVERLAY_ID}`);
        if (!overlay) {
            overlay = document.createElement("div");
            overlay.id = OVERLAY_ID;
            // ホイールの連続入力を読み上げキューへ積まない。現在値は操作ヘッダーで参照できる。
            overlay.setAttribute("aria-hidden", "true");
            player.appendChild(overlay);
        }
        const speedText = kind === "speed" ? value.toFixed(2).replace(/0$/, "") : "";
        overlay.textContent = kind === "speed" ? `再生速度 ${speedText}倍` : `音量 ${value}%`;
        overlay.classList.add("is-visible");
        clearTimeout(overlayTimer);
        overlayTimer = setTimeout(() => {
            overlay.classList.remove("is-visible");
            overlayTimer = 0;
        }, 2400);
    }

    function clearValueOverlay() {
        clearTimeout(overlayTimer);
        overlayTimer = 0;
        document.getElementById(OVERLAY_ID)?.remove();
    }

    function updateLabels() {
        const toolbar = document.getElementById(TOOLBAR_ID);
        if (!toolbar) return;
        const liveVideo = !!video && videoId === currentWatchVideoId();
        const available = liveVideo && !adActive();
        toolbar.querySelectorAll("[data-playback-action]").forEach(button => {
            button.disabled = button.dataset.playbackAction === "play-toggle" ? !liveVideo : !available;
        });
        const unavailableText = !video ? "動画を準備中" : adActive() ? "広告再生中" : "";
        const speedStatus = toolbar.querySelector(".youyaku-speed-value");
        if (speedStatus) {
            const text = unavailableText || `速度: ${video.playbackRate.toFixed(1)}`;
            if (speedStatus.textContent !== text) speedStatus.textContent = text;
            const gauge = toolbar.querySelector(".youyaku-speed-status .youyaku-gauge-needle");
            if (gauge) gauge.setAttribute("d", !video || video.playbackRate === 1 ? "M12 12L9 6.8" : video.playbackRate > 1 ? "M12 12L17.2 9" : "M12 12L6.8 15");
        }
        const volumeStatus = toolbar.querySelector(".youyaku-volume-status");
        if (volumeStatus) {
            const text = unavailableText ? "音量: —" : `音量: ${video.muted ? 0 : Math.round(video.volume * 100)}`;
            if (volumeStatus.textContent !== text) volumeStatus.textContent = text;
        }
        const status = toolbar.querySelector(".youyaku-header-status");
        if (status) status.title = [speedSyncError, volumeSyncError].filter(Boolean).join(" / ");
        const task = toolbar.querySelector(".youyaku-task-status");
        if (task && !panelLoading) {
            if (speedSyncError || volumeSyncError) {
                task.textContent = speedSyncError ? "速度同期エラー" : "音量同期エラー";
                task.dataset.playbackError = "true";
            } else if (task.dataset.playbackError) {
                task.textContent = "";
                delete task.dataset.playbackError;
            }
        }
        const play = toolbar.querySelector('[data-playback-action="play-toggle"]');
        if (play) {
            const paused = !video || video.paused || video.ended;
            const icon = paused ? "play" : "pause";
            if (play.dataset.icon !== icon) {
                play.innerHTML = controlIcon(icon);
                play.dataset.icon = icon;
            }
            play.title = paused ? "再生" : "一時停止";
            play.setAttribute("aria-label", play.title);
        }
        const toggle = toolbar.querySelector(".youyaku-pin");
        if (toggle) {
            const enabled = settings.splitPlayerView && !splitPaused;
            const actionLabel = enabled ? "動画固定をオフにする" : "動画固定をオンにする";
            toggle.setAttribute("aria-pressed", String(enabled));
            toggle.setAttribute("aria-label", actionLabel);
            toggle.classList.toggle("is-off", !enabled);
            toggle.title = splitError || actionLabel;
        }
    }

    function applySpeed() {
        if (!video || adActive() || !videoId || videoId !== currentWatchVideoId()) return;
        // 速度の設定だけを行い、pause/play や currentTime には触れない。
        try {
            video.defaultPlaybackRate = desiredSpeed;
            video.playbackRate = desiredSpeed;
        } catch (_) { /* 対応外のメディアでは元の速度を維持する。 */ }
        pendingSpeed = {
            videoId,
            playbackRate: desiredSpeed,
            // URL、watch DOM、内部プレイヤーの更新順が一定でないため、SPA 遷移の
            // 一時的不一致に限ってこの時刻まで再試行する。最新操作が常に上書きする。
            retryUntil: Date.now() + PLAYER_SYNC_RETRY_WINDOW_MS,
            retryCount: 0,
        };
        void syncSpeed();
        updateLabels();
    }

    async function syncSpeed() {
        if (speedSyncRunning) return;
        speedSyncRunning = true;
        try {
            // ホイール連続操作を直列化し、未送信の速度は最新値だけを残す。
            // 応答のたびに古い速度をvideoへ書き戻すことはしない。
            while (pendingSpeed) {
                const request = pendingSpeed;
                pendingSpeed = null;
                try {
                    // 再試行期限などcontent側だけの状態はbackgroundへ渡さず、
                    // プレイヤー操作に必要な最小フィールドだけを送る。
                    const result = await withDeadline(browser.runtime.sendMessage({
                        type: "setPlayerPlaybackRate",
                        videoId: request.videoId,
                        playbackRate: request.playbackRate,
                    }), 3000, "速度同期");
                    if (!result?.ok && result?.retryable && request.videoId === videoId &&
                        currentWatchVideoId() === request.videoId && Date.now() < request.retryUntil) {
                        // 新しいホイール／ボタン操作が待っていれば古い要求は捨てる。
                        // なければ同一要求だけを再投入し、動画遷移中にエラーを表示しない。
                        await delay(PLAYER_SYNC_RETRY_INTERVAL_MS);
                        if (!pendingSpeed && request.videoId === videoId && currentWatchVideoId() === request.videoId) {
                            pendingSpeed = { ...request, retryCount: request.retryCount + 1 };
                        }
                        continue;
                    }
                    if (!result?.ok) throw new Error(result?.error || "YouTube の速度同期に失敗しました");
                    if (request.videoId === videoId) speedSyncError = "";
                } catch (error) {
                    logEvent("player-speed-sync-error", { videoId: request.videoId, error: String(error) });
                    if (request.videoId === videoId && currentWatchVideoId() === request.videoId) {
                        speedSyncError = "速度同期に失敗しました。ページを再読み込みしてください。";
                    }
                }
            }
        } finally { speedSyncRunning = false; updateLabels(); }
    }

    function clearSpeedTimers() {
        speedTimers.forEach(timer => clearTimeout(timer));
        speedTimers.clear();
    }

    function scheduleSpeed() {
        clearSpeedTimers();
        applySpeed();
        // 読み込み直後に YouTube が1倍へ戻す場合だけ短時間再適用する。
        // 常時の書き戻しはせず、通常の速度メニューとも共存させる。
        for (const delay of [200, 800]) {
            const timer = setTimeout(() => { speedTimers.delete(timer); applySpeed(); }, delay);
            speedTimers.add(timer);
        }
    }

    function onRateChange() {
        const current = video ? video.playbackRate : null;
        const changed = observedSpeed != null && current !== observedSpeed;
        observedSpeed = current;
        // 初期速度の適用・拡張自身の同期はユーザー操作として再表示しない。
        if (changed && !speedTimers.size && !speedSyncRunning && !pendingSpeed) showValueOverlay("speed", current);
        if (video && !adActive() && !speedTimers.size && !speedSyncRunning) desiredSpeed = normalizedSpeed(video.playbackRate);
        updateLabels();
    }

    function onVolumeChange() {
        const current = video ? (video.muted ? 0 : Math.round(video.volume * 100)) : null;
        const changed = observedVolume != null && current !== observedVolume;
        observedVolume = current;
        if (changed && !volumeSyncRunning && requestedVolume == null) showValueOverlay("volume", current);
        updateLabels();
    }

    function change(action) {
        if (!video || videoId !== currentWatchVideoId()) return;
        if (action === "play-toggle") {
            if (video.paused || video.ended) {
                // 明示的な再生操作は自動再生抑制から除外し、現在位置を維持する。
                userAllowedPlaybackVideoId = videoId;
                userPlayIntentUntil = Date.now() + 3000;
                video.play()?.catch(error => logEvent("player-play-error", { error: String(error) }));
            } else video.pause();
            updateLabels();
            return;
        }
        if (adActive()) return;
        if (action.startsWith("speed")) {
            clearSpeedTimers();
            const before = video.playbackRate;
            const base = speedSyncRunning ? desiredSpeed : video.playbackRate;
            desiredSpeed = action === "speed-normal"
                ? 1
                : normalizedSpeed(Math.max(0.1, base + (action === "speed-up" ? 0.1 : -0.1)));
            applySpeed();
            if (video.playbackRate !== before) showValueOverlay("speed", video.playbackRate);
        } else {
            const before = video.muted ? 0 : Math.round(video.volume * 100);
            const base = requestedVolume != null ? requestedVolume / 100 : (video.muted ? 0 : video.volume);
            const next = Math.round(Math.min(1, Math.max(0, base + (action === "volume-up" ? 0.01 : -0.01))) * 100) / 100;
            video.volume = next;
            video.muted = next === 0;
            requestedVolume = Math.round(next * 100);
            pendingVolume = {
                videoId,
                volume: Math.round(next * 100),
                // DOM上の音量は即時反映し、YouTube内部状態とスライダーの同期だけを
                // SPA遷移完了まで再試行する。連続操作では常に最新値が優先される。
                retryUntil: Date.now() + PLAYER_SYNC_RETRY_WINDOW_MS,
                retryCount: 0,
            };
            void syncVolume();
            if (requestedVolume !== before) showValueOverlay("volume", requestedVolume);
        }
        updateLabels();
    }

    async function syncVolume() {
        if (volumeSyncRunning) return;
        volumeSyncRunning = true;
        try {
            // 連続ホイール操作は直列化し、未送信分は最新値へまとめる。
            // 古い応答を video へ書き戻さないので、新しい操作を巻き戻さない。
            while (pendingVolume) {
                const request = pendingVolume;
                pendingVolume = null;
                try {
                    const result = await withDeadline(browser.runtime.sendMessage({
                        type: "setPlayerVolume",
                        videoId: request.videoId,
                        volume: request.volume,
                    }), 3000, "音量同期");
                    if (!result?.ok && result?.retryable && request.videoId === videoId &&
                        currentWatchVideoId() === request.videoId && Date.now() < request.retryUntil) {
                        await delay(PLAYER_SYNC_RETRY_INTERVAL_MS);
                        if (!pendingVolume && request.videoId === videoId && currentWatchVideoId() === request.videoId) {
                            pendingVolume = { ...request, retryCount: request.retryCount + 1 };
                        }
                        continue;
                    }
                    if (!result?.ok) throw new Error(result?.error || "YouTube の音量同期に失敗しました");
                    if (request.videoId === videoId) { volumeSyncError = ""; updateLabels(); }
                } catch (error) {
                    logEvent("player-volume-sync-error", { videoId: request.videoId, error: String(error) });
                    if (request.videoId === videoId && currentWatchVideoId() === request.videoId) {
                        volumeSyncError = "音量同期に失敗しました。ページを再読み込みしてください。";
                        updateLabels();
                    }
                }
            }
        } finally { volumeSyncRunning = false; requestedVolume = null; }
    }

    function onWheel(event) {
        if (!settings.wheelPlaybackControls || !video || adActive() || !event.cancelable ||
            event.ctrlKey || event.metaKey || event.altKey || location.pathname !== "/watch") return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target || !target.closest(`#movie_player, #${TOOLBAR_ID}`) ||
            target.closest("input, textarea, select, [contenteditable], [role='slider'], .ytp-settings-menu, .ytp-panel-menu")) return;
        // 横成分が優勢なら速度、縦成分が優勢なら音量。斜め操作で両方を変更しない。
        const axis = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? "x" : "y";
        const delta = axis === "x" ? event.deltaX : event.deltaY;
        if (!Number.isFinite(delta) || !delta) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const now = performance.now();
        if (axis !== wheelAxis || now - wheelTime > 250 || Math.sign(delta) !== Math.sign(wheelTotal)) wheelTotal = 0;
        wheelAxis = axis;
        wheelTime = now;
        // ホイールの行単位とタッチパッドのピクセル単位を揃える。1イベントを
        // 最大40へ丸めることで、標準感度1は従来どおり最大1段だけ変更する。
        // 高感度では同じ物理操作を複数の0.1倍／1%操作として処理する。
        const normalizedDelta = delta * (event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 100 : 1);
        const sensitivity = axis === "x"
            ? normalizedWheelSensitivity(settings.playbackWheelSensitivity, 1)
            : normalizedWheelSensitivity(settings.volumeWheelSensitivity, 2);
        const boundedDelta = Math.sign(normalizedDelta) * Math.min(Math.abs(normalizedDelta), 40);
        wheelTotal += boundedDelta * sensitivity;
        wheelTotal = Math.max(-200, Math.min(200, wheelTotal));
        if (Math.abs(wheelTotal) < 40 || now - lastAdjustment < 120) return;
        const steps = Math.min(5, Math.floor(Math.abs(wheelTotal) / 40));
        const action = axis === "x"
            ? (delta > 0 ? "speed-up" : "speed-down")
            : (delta < 0 ? "volume-up" : "volume-down");
        for (let index = 0; index < steps; index++) change(action);
        wheelTotal -= Math.sign(wheelTotal) * steps * 40;
        lastAdjustment = now;
    }

    function setSplit(enabled) {
        // 通常表示のytd-playerはoverflow:hiddenを持つ。内側のmovie_playerだけを
        // 固定すると、祖先の描画領域がコメント側に残り、Safariで映像が切り取られ得る。
        // 外側の表示ホストを固定し、内部プレーヤーはその範囲いっぱいに収める。
        // 要素自体の移動・複製はせず、モード切替で親が変わった場合も付け直す。
        const nextHost = enabled ? (player?.closest("ytd-player") || player) : null;
        if (fixedHost !== nextHost) {
            fixedHost?.classList.remove(FIXED_HOST_CLASS);
            fixedHost = nextHost;
            fixedHost?.classList.add(FIXED_HOST_CLASS);
        }
        if (splitActive === enabled) return;
        const columns = watch && watch.querySelector("#columns");
        const previousScroll = enabled ? window.scrollY : (columns ? columns.scrollTop : 0);
        splitActive = enabled;
        document.documentElement.classList.toggle(SPLIT_CLASS, enabled);
        // 上下分割ではページ全体を止め、下側の元の columns だけをスクロールさせる。
        // video 自体を移動しないので再読み込みや再生位置のリセットを避けられる。
        if (enabled) {
            window.scrollTo(0, 0);
            if (columns) columns.scrollTop = previousScroll;
        } else if (location.pathname === "/watch") {
            window.scrollTo(0, previousScroll);
        }
        window.dispatchEvent(new Event("resize"));
    }

    function releaseTheater() {
        const session = theaterSession;
        theaterSession = null;
        // 自分が切り替えた同じ動画だけを復元する。元からシアターなら変更しない。
        if (session?.restore && session.watch === watch && session.id === currentWatchVideoId() &&
            watch?.hasAttribute("theater") && !watch.hasAttribute("fullscreen")) {
            player?.querySelector(".ytp-size-button")?.click();
        }
    }

    async function prepareFixedLayout() {
        const session = { watch, id: videoId, restore: !watch.hasAttribute("theater"), ready: false };
        theaterSession = session;
        try {
            // 通常表示では動画がスクロール領域 #columns の子孫になる。
            // Safariの描画問題を避けるため、YouTube自身に領域外へ移してもらい、
            // 実際の移動が完了するまでは固定用CSSを一切適用しない。
            if (session.restore) {
                const button = player.querySelector(".ytp-size-button");
                if (!button) throw new Error("シアターモードの切替ボタンが見つかりません");
                button.click();
            }
            const deadline = Date.now() + 2500;
            while (theaterSession === session && currentWatchVideoId() === session.id) {
                if (watch?.hasAttribute("theater") && player?.isConnected && !player.closest("#columns")) {
                    session.ready = true;
                    queueRefresh();
                    return;
                }
                if (Date.now() >= deadline) throw new Error("シアターモードへの切替が完了しませんでした");
                await delay(50);
            }
        } catch (error) {
            if (theaterSession !== session) return;
            setSplit(false);
            splitPaused = true;
            splitError = "動画固定を開始できません。シアターモードに切り替えて再試行してください。";
            releaseTheater();
            logEvent("player-pin-layout-error", { videoId: session.id, error: String(error) });
            updateLabels();
        }
    }

    // シアターモードのライブ配信では、YouTubeがチャットを画面右端に固定し（上端から下端まで）、
    // #columns の右側にチャット幅の余白を取る。動画固定中にそのままにすると、チャットの上半分が
    // 動画の裏に隠れ、下半分がコメント・要約の領域に重なる。チャットを動画の下へ収め、
    // コメント側の本文をチャットの左までにする（幅はチャットの実測値）。
    // チャットは #columns の子孫なので、#columns 自体は全幅のまま右余白で場所を空ける。
    // #columns の幅を縮めると、Safariではスクロールする祖先の外にある固定要素（チャット）が
    // 切り取られ、中身が空白になる（v2.0.18で利用者が報告。Chromeでは起きない。原因は推定）。
    function updateSideChat() {
        const chat = watch?.querySelector("#chat-container > ytd-live-chat-frame#chat");
        const style = chat && getComputedStyle(chat);
        const width = chat && watch.hasAttribute("live-chat-present-and-expanded") &&
            style.position === "fixed" && style.display !== "none" && !chat.hidden
            ? Math.round(chat.getBoundingClientRect().width) : 0;
        document.documentElement.style.setProperty("--youyaku-side-chat-width", `${width}px`);
        const changed = document.documentElement.classList.contains(SIDE_CHAT_CLASS) !== width > 0;
        document.documentElement.classList.toggle(SIDE_CHAT_CLASS, width > 0);
        if (changed && width > 0) {
            // Safari実機での表示不具合を後から調べられるよう、配置だけを記録する（チャット本文は読まない）。
            requestAnimationFrame(() => {
                const rect = (element) => {
                    const box = element?.getBoundingClientRect();
                    return box ? [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)] : null;
                };
                logEvent("live-chat-layout", {
                    chat: rect(chat), iframe: rect(chat.querySelector("iframe")),
                    columns: rect(watch?.querySelector("#columns")), primary: rect(watch?.querySelector("#primary")),
                });
            });
        }
    }

    function updateSplit() {
        const fullscreen = document.fullscreenElement || document.webkitFullscreenElement ||
            (video && video.webkitDisplayingFullscreen) || (watch && watch.hasAttribute("fullscreen"));
        const mini = document.pictureInPictureElement || (video && video.webkitPresentationMode === "picture-in-picture") ||
            document.querySelector("ytd-miniplayer[active]");
        const eligible = settings.splitPlayerView && !splitPaused && !isMobile && !isIOSDevice &&
            location.pathname === "/watch" && !!player && !!watch &&
            !fullscreen && !mini && window.innerWidth >= 700 && window.innerHeight >= 500;
        if (!settings.splitPlayerView) {
            setSplit(false);
            releaseTheater();
        }
        if (eligible && (!watch.hasAttribute("theater") || player.closest("#columns"))) {
            const wasFixed = splitActive;
            setSplit(false);
            if ((theaterSession?.ready || wasFixed) && !watch.hasAttribute("theater")) {
                // YouTube側で通常表示を選び直した意思を尊重し、勝手に再切替しない。
                splitPaused = true;
                theaterSession = null;
            } else if (!theaterSession) void prepareFixedLayout();
            updateLabels();
            return;
        }
        if (eligible) {
            const header = document.querySelector("#masthead-container");
            const top = Math.max(0, Math.min(100, header ? header.getBoundingClientRect().bottom : 56));
            document.documentElement.style.setProperty("--youyaku-player-top", `${top}px`);
            // 横幅と動画本来の縦横比で高さを決め、検索バーを除く画面全体まで許容する。
            // メタデータ取得前は16:9を使う。コメント用の最低高さは確保しない。
            const ratio = video?.videoWidth > 0 && video?.videoHeight > 0
                ? video.videoHeight / video.videoWidth : 9 / 16;
            const height = Math.min(window.innerWidth * ratio, window.innerHeight - top);
            document.documentElement.style.setProperty("--youyaku-player-height", `${height}px`);
            updateSideChat();
        } else {
            document.documentElement.classList.remove(SIDE_CHAT_CLASS);
        }
        setSplit(!!eligible);
        updateLabels();
    }

    function refresh() {
        frame = 0;
        if (isMobile || isIOSDevice || location.pathname !== "/watch") { reset(); return; }
        const id = currentWatchVideoId();
        const nextWatch = document.querySelector("ytd-watch-flexy:not([hidden])");
        if (!id || (nextWatch && nextWatch.getAttribute("video-id") !== id)) { setSplit(false); return; }
        const changedVideoId = videoId !== id;
        if (changedVideoId) {
            clearValueOverlay();
            videoId = id;
            desiredSpeed = normalizedSpeed(settings.defaultPlaybackSpeed);
            // 前の動画で表示したエラーを新しい動画へ持ち越さない。
            speedSyncError = "";
            pendingSpeed = null;
            volumeSyncError = "";
            pendingVolume = null;
            requestedVolume = null;
        }
        if (watch !== nextWatch) {
            watchObserver?.disconnect();
            watch = nextWatch;
            if (watch) {
                // プレーヤーの差し替えだけを捕捉。文字列や全属性の監視は行わない。
                watchObserver = new MutationObserver(records => {
                    if (records.some(record => record.type === "attributes" ||
                        [...record.addedNodes, ...record.removedNodes].some(node => node instanceof Element &&
                            (node.matches("video, #movie_player, #youyaku-watch-toolbar") || node.querySelector("video, #movie_player"))))) queueRefresh();
                });
                // チャットの開閉（live-chat-present-and-expanded・fixed-panels）でも配置を計算し直す。
                watchObserver.observe(watch, { childList: true, subtree: true, attributes: true, attributeFilter: ["theater", "fullscreen", "video-id", "live-chat-present-and-expanded", "fixed-panels"] });
            }
        }
        const nextPlayer = watch && watch.querySelector("#movie_player");
        if (player !== nextPlayer) {
            clearValueOverlay();
            playerObserver?.disconnect();
            player = nextPlayer;
            if (player) {
                playerObserver = new MutationObserver(() => {
                    const active = adActive();
                    if (adWasActive && !active) scheduleSpeed();
                    adWasActive = active;
                    updateSplit();
                });
                playerObserver.observe(player, { attributes: true, attributeFilter: ["class"] });
            }
        }
        const nextVideo = player && player.querySelector("video");
        if (video !== nextVideo) {
            unbindVideo();
            video = nextVideo;
            if (video) {
                observedSpeed = video.playbackRate;
                observedVolume = video.muted ? 0 : Math.round(video.volume * 100);
                video.addEventListener("loadedmetadata", scheduleSpeed);
                video.addEventListener("loadedmetadata", updateSplit);
                video.addEventListener("resize", updateSplit);
                video.addEventListener("ratechange", onRateChange);
                video.addEventListener("volumechange", onVolumeChange);
                for (const type of ["play", "pause", "ended", "emptied"]) video.addEventListener(type, updateLabels);
                for (const type of ["enterpictureinpicture", "leavepictureinpicture", "webkitpresentationmodechanged", "webkitbeginfullscreen", "webkitendfullscreen"]) video.addEventListener(type, updateSplit);
                scheduleSpeed();
            }
        } else if (changedVideoId) {
            // YouTube が同じ video 要素を再利用しても、新しい動画には既定速度を適用する。
            scheduleSpeed();
        }
        adWasActive = adActive();
        updateSplit();
        const summary = document.getElementById(WATCH_BUTTON_ID);
        if (summary) attach(summary);
    }

    function queueRefresh() {
        if (!frame) frame = requestAnimationFrame(refresh);
    }

    function attach(summary) {
        if (isMobile || isIOSDevice) return;
        const toolbar = summary.closest(`#${TOOLBAR_ID}`);
        if (!toolbar) return;
        if (!toolbar.dataset.playbackBound) {
            toolbar.dataset.playbackBound = "true";
            toolbar.querySelectorAll("[data-playback-action]").forEach(button => {
                button.addEventListener("click", event => {
                    event.preventDefault(); event.stopPropagation();
                    change(button.dataset.playbackAction);
                });
            });
            const toggle = toolbar.querySelector(".youyaku-pin");
            toggle.addEventListener("click", async event => {
                event.preventDefault(); event.stopPropagation();
                settings.splitPlayerView = !(settings.splitPlayerView && !splitPaused);
                splitPaused = false;
                splitError = "";
                updateSplit();
                await browser.storage.local.set({ splitPlayerView: settings.splitPlayerView });
            });
        }
        updateLabels();
    }

    function reset() {
        clearSpeedTimers();
        clearValueOverlay();
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        setSplit(false);
        releaseTheater();
        splitPaused = false;
        splitError = "";
        watchObserver?.disconnect();
        playerObserver?.disconnect();
        watch = null;
        player = null;
        unbindVideo();
        video = null;
        videoId = "";
        wheelTotal = 0;
        pendingVolume = null;
        requestedVolume = null;
        volumeSyncError = "";
        pendingSpeed = null;
        speedSyncError = "";
        // ヘッダーは要約UIが所有する。プレーヤー再接続では破棄しない。
        updateLabels();
    }

    function unbindVideo() {
        if (!video) return;
        video.removeEventListener("loadedmetadata", scheduleSpeed);
        video.removeEventListener("loadedmetadata", updateSplit);
        video.removeEventListener("resize", updateSplit);
        video.removeEventListener("ratechange", onRateChange);
        video.removeEventListener("volumechange", onVolumeChange);
        observedSpeed = null;
        observedVolume = null;
        for (const type of ["play", "pause", "ended", "emptied"]) video.removeEventListener(type, updateLabels);
        for (const type of ["enterpictureinpicture", "leavepictureinpicture", "webkitpresentationmodechanged", "webkitbeginfullscreen", "webkitendfullscreen"]) video.removeEventListener(type, updateSplit);
    }

    function configure(next) {
        const changed = settings.defaultPlaybackSpeed !== next.defaultPlaybackSpeed;
        if (settings.splitPlayerView !== next.splitPlayerView) { splitPaused = false; splitError = ""; }
        settings = {
            ...settings,
            ...next,
            playbackWheelSensitivity: normalizedWheelSensitivity(next.playbackWheelSensitivity, 1),
            volumeWheelSensitivity: normalizedWheelSensitivity(next.volumeWheelSensitivity, 2),
        };
        if (panelContext && !panelLoading && !panelContext.currentResponse) {
            panelContext.compressionRatio = normalizeCompressionRatio(next.compressionRatio);
            updateDesktopPanelState();
        }
        if (changed) { desiredSpeed = normalizedSpeed(settings.defaultPlaybackSpeed); scheduleSpeed(); }
        queueRefresh();
    }

    function start() {
        if (isMobile || isIOSDevice) return;
        const style = document.createElement("style");
        style.textContent = `
/* 白抜きアイコンのコントラストを保つため、操作ヘッダーは明暗テーマ共通で
   チャコール色にする。本文は引き続きYouTubeのテーマに合わせる。 */
#${PANEL_ID} #${TOOLBAR_ID} { display:flex; flex-direction:row; flex-wrap:wrap; align-items:center; gap:3px; margin:0; padding:8px 10px; color:#fff; background:#212121; }
#${PANEL_ID} #${TOOLBAR_ID} button { min-height:32px; padding:4px; border:0; border-radius:6px; background:transparent; color:#fff; font:600 13px/1.2 system-ui; cursor:pointer; }
#${PANEL_ID} #${TOOLBAR_ID} button:hover:not(:disabled) { background:#ffffff20; }
#${PANEL_ID} #${TOOLBAR_ID} #${WATCH_BUTTON_ID} { display:inline-flex; align-items:center; gap:6px; flex:0 0 auto; min-height:36px; font-size:16px; font-weight:700; }
#${TOOLBAR_ID} .youyaku-watch-logo { width:28px; height:22px; }
#${PANEL_ID} #${TOOLBAR_ID} .youyaku-icon-button { width:30px; height:32px; display:inline-flex; align-items:center; justify-content:center; }
#${TOOLBAR_ID} .youyaku-control-icon { display:block; flex:0 0 auto; width:24px; height:24px; overflow:visible; }
#${PANEL_ID} #${TOOLBAR_ID} button:disabled { opacity:.35; cursor:default; }
#${PANEL_ID} #${TOOLBAR_ID} button:focus-visible { outline:2px solid #75baff; outline-offset:2px; }
#${TOOLBAR_ID} .youyaku-header-status { display:flex; flex-wrap:wrap; align-items:center; column-gap:7px; row-gap:2px; margin:0 5px; min-width:0; font:500 11px/1.5 system-ui; font-variant-numeric:tabular-nums; }
#${TOOLBAR_ID} .youyaku-header-status > span { white-space:nowrap; }
#${TOOLBAR_ID} .youyaku-speed-status { display:inline-flex; align-items:center; gap:3px; }
#${TOOLBAR_ID} .youyaku-speed-status .youyaku-control-icon { width:16px; height:16px; }
#${TOOLBAR_ID} .youyaku-task-status:empty { display:none; }
#${TOOLBAR_ID} .youyaku-task-status { color:#c9ddff; }
#${TOOLBAR_ID} .youyaku-pin.is-off { opacity:.4; }
#${PANEL_ID} #${TOOLBAR_ID} .youyaku-close { margin-left:auto; }
#${PANEL_ID}.is-collapsed .youyaku-body { display:none; }
#${PANEL_ID}.is-collapsed #${TOOLBAR_ID} { border-radius:14px; border-bottom:0; }
#${PANEL_ID}.is-collapsed .youyaku-close svg { transform:rotate(45deg); }
#movie_player > #${OVERLAY_ID} { position:absolute; top:50%; left:50%; z-index:80; transform:translate(-50%,-50%); pointer-events:none; user-select:none; white-space:nowrap; padding:12px 20px; border-radius:12px; background:rgba(0,0,0,.76); color:#fff; font:700 clamp(20px,3vw,34px)/1.3 system-ui; font-variant-numeric:tabular-nums; text-shadow:0 1px 2px #000; opacity:0; transition:opacity .18s ease; }
#movie_player > #${OVERLAY_ID}.is-visible { opacity:1; }
html.${SPLIT_CLASS}, html.${SPLIT_CLASS} body { overflow:hidden !important; }
html.${SPLIT_CLASS} ytd-watch-flexy #columns { position:fixed !important; top:calc(var(--youyaku-player-top) + var(--youyaku-player-height)) !important; bottom:0 !important; left:0 !important; width:100% !important; max-width:none !important; height:auto !important; min-height:0 !important; overflow-y:auto !important; overflow-x:hidden !important; overscroll-behavior-y:contain; }
html.${SPLIT_CLASS}.${SIDE_CHAT_CLASS} ytd-watch-flexy #columns { right:0 !important; width:auto !important; box-sizing:border-box !important; padding-right:var(--youyaku-side-chat-width) !important; }
html.${SPLIT_CLASS}.${SIDE_CHAT_CLASS} ytd-watch-flexy #chat-container > ytd-live-chat-frame#chat { top:calc(var(--youyaku-player-top) + var(--youyaku-player-height)) !important; bottom:0 !important; height:auto !important; max-height:none !important; }
html.${SPLIT_CLASS} ytd-watch-flexy #player, html.${SPLIT_CLASS} ytd-watch-flexy #full-bleed-container { height:0 !important; min-height:0 !important; padding:0 !important; }
html.${SPLIT_CLASS} ytd-watch-flexy .${FIXED_HOST_CLASS} { display:block !important; position:fixed !important; top:var(--youyaku-player-top) !important; left:0 !important; width:100vw !important; height:var(--youyaku-player-height) !important; min-height:0 !important; max-height:none !important; max-width:none !important; z-index:2000 !important; border-radius:0 !important; background:#000 !important; }
html.${SPLIT_CLASS} .${FIXED_HOST_CLASS} > #container { width:100% !important; height:100% !important; }
html.${SPLIT_CLASS} .${FIXED_HOST_CLASS} #movie_player { position:relative !important; top:0 !important; left:0 !important; width:100% !important; height:100% !important; min-height:0 !important; border-radius:0 !important; }
html.${SPLIT_CLASS} #movie_player .html5-video-container { width:100% !important; height:100% !important; }
html.${SPLIT_CLASS} #movie_player video { top:0 !important; left:0 !important; width:100% !important; height:100% !important; object-fit:contain !important; }
html.${SPLIT_CLASS} #movie_player .ytp-cued-thumbnail-overlay-image { background-size:contain !important; background-repeat:no-repeat !important; }
html.${SPLIT_CLASS} #movie_player .ytp-chrome-bottom { left:12px !important; width:calc(100% - 24px) !important; }
`;
        document.head.appendChild(style);
        document.addEventListener("wheel", onWheel, { passive: false, capture: true });
        document.addEventListener("fullscreenchange", queueRefresh);
        document.addEventListener("webkitfullscreenchange", queueRefresh);
        window.addEventListener("resize", queueRefresh);
        window.addEventListener("pagehide", reset);
        window.addEventListener("pageshow", () => {
            // 戻る／進むでページキャッシュから復帰した時は start が再実行されない。
            // pagehide で除去した操作列をここで再作成する。
            injectWatchSummaryButton();
            queueRefresh();
        });
        loadPageSettings().then(configure);
        // 通常はページイベントで発見する。初期描画が遅い場合だけ有限回再確認する。
        for (const delay of [0, 500, 1500, 3000, 6000]) setTimeout(queueRefresh, delay);
    }
    return { start, refresh: queueRefresh, attach, configure, reset };
})();

installPlaybackListeners();

if (document.body) {
    start();
} else {
    document.addEventListener("DOMContentLoaded", start, { once: true });
}
