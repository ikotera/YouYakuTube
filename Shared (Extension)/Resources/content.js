// YouYakuTube content script
// YouTube の watch ページで字幕パネルを操作し、取得した字幕を background へ渡す。
// API キーと Gemini 通信はネイティブ側に閉じ込め、このページスクリプトでは扱わない。

"use strict";

const DEV_BUILD = "dev-20260717-ios-ad-transcript-v3";
const PANEL_ID = "youyaku-panel";
const WATCH_BUTTON_ID = "youyaku-watch-button";
const SUMMARY_BUTTON_LABEL = "YouYakuTube";
const TRANSCRIPT_BUTTON_WAIT_MS = 2500;
const TRANSCRIPT_CONTENT_WAIT_MS = 12000;
const TRANSCRIPT_MIN_OBSERVE_MS = 1200;
const TRANSCRIPT_STABLE_MS = 800;
const MAIN_VIDEO_STABLE_MS = 800;
const AD_WAIT_TIMEOUT_MS = 180000;
const isMobile = location.hostname === "m.youtube.com";
const isIOSDevice = /iPad|iPhone|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const PAGE_DEFAULTS = {
    autoSummarizeOnWatchOpen: true,
    pauseOnWatchOpen: true,
    debugMode: false,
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
let postAdPauseTimer = 0;

// ---- 動画情報と設定 -----------------------------------------------------------

function canonicalWatchUrl(videoId) {
    return `https://www.youtube.com/watch?v=${videoId}`;
}

async function loadPageSettings() {
    if (cachedPageSettings) return cachedPageSettings;
    try {
        cachedPageSettings = { ...PAGE_DEFAULTS, ...(await browser.storage.local.get(Object.keys(PAGE_DEFAULTS))) };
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
            }
        }
    });
}

function debugModeEnabled() {
    return !!(cachedPageSettings && cachedPageSettings.debugMode);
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
#${PANEL_ID} .youyaku-error { color: #d33; }
#${PANEL_ID} .youyaku-muted { opacity: 0.7; font-size: 13px; }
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
    const flexy = document.querySelector("ytd-watch-flexy[video-id]");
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
        return {
            ok: false,
            reason: routeFailure,
            attempts,
            scrollDelta: window.scrollY - startedScrollY,
            pageProbe: routeFailure === "unsupported-mobile-dom" ? mobilePageProbe() : null,
        };
    }

    const playbackReady = await waitForStableMainVideo(expectedVideoId, signal, onPhase);
    if (!playbackReady.ok || signal.aborted || generation !== transcriptAttemptGeneration) {
        return {
            ok: false,
            reason: playbackReady.reason || "navigation-changed",
            attempts,
            scrollDelta: window.scrollY - startedScrollY,
            playbackState: playbackReady.state || youtubePlaybackState(expectedVideoId),
        };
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
        return {
            ok: true,
            text: cached.text,
            lineCount: cached.lineCount,
            source: "transcript-memory-cache",
            attempts,
            quality: cached.quality,
            scrollDelta: window.scrollY - startedScrollY,
        };
    }

    let lines = transcriptSegmentsFromDom();
    const existingQuality = transcriptQuality(lines);
    if (existingQuality.complete) {
        return { ok: true, text: lines.join("\n"), lineCount: lines.length, source: "transcript-dom-existing", attempts, quality: existingQuality, scrollDelta: window.scrollY - startedScrollY };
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
            return { ok: true, text: lines.join("\n"), lineCount: lines.length, source: "transcript-dom-existing-completed", attempts, quality: existingResult.quality, scrollDelta: window.scrollY - startedScrollY };
        }
        return {
            ok: false,
            reason: existingResult.reason || "transcript-partial-timeout",
            lineCount: existingQuality.lineCount,
            attempts,
            quality: existingResult.quality || existingQuality,
            segmentCount: existingResult.segmentCount || 0,
            scrollDelta: window.scrollY - startedScrollY,
            panelProbe: transcriptPanelProbe(),
        };
    }

    let button = findTranscriptButtonInDescription();
    if (!button) {
        button = await waitForDomCondition(findTranscriptButtonInDescription, TRANSCRIPT_BUTTON_WAIT_MS, signal);
    }
    if (signal.aborted || generation !== transcriptAttemptGeneration) {
        return { ok: false, reason: "navigation-changed", attempts, scrollDelta: window.scrollY - startedScrollY };
    }
    if (!button || !clickShowTranscript(attempts)) {
        return {
            ok: false,
            reason: "transcript-button-not-found",
            attempts,
            scrollDelta: window.scrollY - startedScrollY,
            panelProbe: transcriptPanelProbe(),
        };
    }

    const result = await waitForTranscriptResult(expectedVideoId, TRANSCRIPT_CONTENT_WAIT_MS, signal, attempts);
    if (result.ok) {
        lines = result.lines;
        return { ok: true, text: lines.join("\n"), lineCount: lines.length, source: "transcript-dom-opened", attempts, quality: result.quality, scrollDelta: window.scrollY - startedScrollY };
    }
    return {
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
    };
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

async function pollSummaryJob(jobId) {
    for (let i = 0; i < 320; i++) {
        await delay(1500);
        const response = await browser.runtime.sendMessage({ type: "getSummaryJob", jobId });
        if (!response) {
            return { ok: false, errorKind: "unknown", error: "background returned no job response", contentBuild: DEV_BUILD };
        }
        if (response.errorKind !== "pending") {
            return response;
        }
    }
    return { ok: false, errorKind: "network", error: "summary job timed out", contentBuild: DEV_BUILD };
}

async function resolvePendingResponse(response) {
    if (response && response.errorKind === "pending" && response.jobId) {
        return await pollSummaryJob(response.jobId);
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
    const ctx = {
        button,
        videoId,
        title: currentVideoTitle(),
        transcript: "",
        currentResponse: null,
        currentDetail: false,
    };
    showPanelLoading(ctx, "字幕取得中");

    const payload = {
        type: "summarize",
        videoId,
        url: canonicalWatchUrl(videoId),
        title: ctx.title,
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
            response = await browser.runtime.sendMessage(payload);
            response = await resolvePendingResponse(response);
            logEvent("summary-response", { videoId, ok: !!(response && response.ok), errorKind: response && response.errorKind, cached: !!(response && response.cached) });
        }
    } catch (err) {
        logEvent("summary-exception", { videoId, error: String(err) });
        response = { ok: false, error: String(err), errorKind: "unknown" };
    } finally {
        button.classList.remove("is-busy");
        button.disabled = false;
        button.textContent = originalLabel;
        if (originalAriaLabel) button.setAttribute("aria-label", originalAriaLabel);
        else button.removeAttribute("aria-label");
    }

    ctx.transcript = payload.transcript || ctx.transcript || "";
    if (currentWatchVideoId() !== videoId) return;
    showPanel(response, ctx);
}

// ---- 結果パネル --------------------------------------------------------------

function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "YouYakuTube");
    document.body.appendChild(panel);

    // パネル外クリックで閉じる。
    document.addEventListener("click", (e) => {
        const eventPath = typeof e.composedPath === "function" ? e.composedPath() : [];
        const summaryButton = e.target && typeof e.target.closest === "function"
            ? e.target.closest(`#${WATCH_BUTTON_ID}`)
            : null;
        if (!eventPath.includes(panel) && !panel.contains(e.target) && !summaryButton) {
            panel.style.display = "none";
        }
    });
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") panel.style.display = "none";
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
        if (panel.style.display === "none") return;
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
    panel.classList.remove("is-sheet");
    panel.style.bottom = "";
    panel.style.width = "";
    panel.style.height = "";
    panel.style.maxHeight = "";
    panel.style.transform = "";
    const rect = button && button.isConnected
        ? button.getBoundingClientRect()
        : { left: 12, right: 772, top: 12, bottom: 48 };
    const width = Math.min(760, window.innerWidth - 24);
    let left = rect.right - width;
    left = Math.max(12, Math.min(left, window.innerWidth - width - 12));
    const panelHeight = Math.min(840, window.innerHeight - 24);
    let top = Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - panelHeight - 12));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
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

function renderSummaryHtml(data, videoId) {
    let html = "";
    if (data.summary) {
        html += `<h4>概要</h4><p>${escapeHtml(data.summary)}</p>`;
    }
    const keyPoints = normalizedKeyPoints(data);
    if (keyPoints.length) {
        html += `<h4>重要ポイント</h4><ul>`;
        for (const item of keyPoints) {
            const seconds = transcriptTimestampSeconds(item.timestamp);
            const timestampLink = item.timestamp && Number.isFinite(seconds)
                ? `<a class="youyaku-timestamp" href="${escapeHtml(canonicalWatchUrl(videoId))}&amp;t=${seconds}s" data-video-id="${escapeHtml(videoId)}" data-seconds="${seconds}">${escapeHtml(item.timestamp)}</a> `
                : "";
            html += `<li>${timestampLink}${escapeHtml(item.point)}</li>`;
        }
        html += `</ul>`;
    }
    if (data.conclusion) {
        html += `<h4>結語</h4><p>${escapeHtml(data.conclusion)}</p>`;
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
    if (data.summary) lines.push("概要", String(data.summary));
    const keyPoints = normalizedKeyPoints(data);
    if (keyPoints.length) {
        lines.push("", "重要ポイント",
            ...keyPoints.map((item) =>
                `・${item.timestamp ? `${item.timestamp} ` : ""}${item.point}`.trim()));
    }
    if (data.conclusion) lines.push("", "結語", String(data.conclusion));
    return lines.join("\n").trim() || fallback || "";
}

function panelHeaderHtml() {
    const version = debugModeEnabled()
        ? `<p class="youyaku-version">${escapeHtml(DEV_BUILD)}</p>`
        : "";
    return `
        <div class="youyaku-header">
            <div class="youyaku-title-block">
                <h3>YouYakuTube</h3>
                ${version}
            </div>
            <button class="youyaku-detail" type="button">詳細な要約</button>
            <button class="youyaku-back" type="button">戻る</button>
            <button class="youyaku-copy" type="button">コピー</button>
            <button class="youyaku-close" type="button" aria-label="閉じる">&times;</button>
        </div>
    `;
}

function attachPanelActions(panel, ctx, plainForCopy, options = {}) {
    panel.querySelector(".youyaku-close").addEventListener("click", () => {
        panel.style.display = "none";
    });

    const detailButton = panel.querySelector(".youyaku-detail");
    detailButton.disabled = !!options.loading || !!(ctx && ctx.currentDetail);
    detailButton.addEventListener("click", () => {
        requestSummaryRefresh(ctx, { detail: true });
    });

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
    injectStyles();
    const panel = ensurePanel();
    panel.style.display = "flex";
    positionPanel(panel, ctx && ctx.button);
    panel.innerHTML = `
        ${panelHeaderHtml()}
        <div class="youyaku-body"><p class="youyaku-muted">${escapeHtml(taskName)}…</p></div>
    `;
    attachPanelActions(panel, ctx, "", { loading: true });
    logPanelGeometry(panel, "loading");
}

function showPanel(response, ctx) {
    logEvent("summary-panel-show", { videoId: ctx && ctx.videoId, ok: !!(response && response.ok), errorKind: response && response.errorKind });
    injectStyles();
    const panel = ensurePanel();
    panel.style.display = "flex";
    positionPanel(panel, ctx.button);

    let bodyHtml = "";
    let plainForCopy = "";

    if (response && response.ok) {
        let data = null;
        try { data = JSON.parse(response.text); } catch (_) { data = null; }
        if (data && typeof data === "object") {
            bodyHtml = renderSummaryHtml(data, ctx.videoId);
            plainForCopy = summaryPlainText(data, response.text);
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

    panel.innerHTML = `
        ${panelHeaderHtml()}
        <div class="youyaku-body">${bodyHtml}</div>
    `;

    ctx.currentResponse = response;
    ctx.currentPlainForCopy = plainForCopy;
    attachPanelActions(panel, ctx, plainForCopy);
    logPanelGeometry(panel, "result");
}

function renderErrorHtml(kind, response) {
    switch (kind) {
        case "no-api-key":
            return `<p class="youyaku-error">Gemini API キーが未設定です。</p>
                    <p class="youyaku-muted">ツールバーの YouYakuTube アイコンを開き、API キーを設定してください。</p>`;
        case "rate-limit":
            return `<p class="youyaku-error">Gemini のレート制限に達しました。</p>
                    <p class="youyaku-muted">${response && response.retryAfter ? `約 ${escapeHtml(response.retryAfter)} 秒後に` : "しばらくしてから"}「再生成」で再試行してください。</p>`;
        case "daily-quota": {
            const resetDate = response && response.quotaResetAt ? new Date(response.quotaResetAt) : null;
            const resetText = resetDate && !Number.isNaN(resetDate.getTime())
                ? resetDate.toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })
                : "太平洋時間の午前0時以降";
            const modelName = response && response.model ? response.model : "gemini-3.1-flash-lite";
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
    if (opts.detail) {
        ctx.currentDetail = true;
    }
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
        response = await browser.runtime.sendMessage({
            type: "summarize",
            videoId: ctx.videoId,
            url: canonicalWatchUrl(ctx.videoId),
            refresh: true,
            detail: !!opts.detail,
            transcript: ctx.transcript || "",
            title: ctx.title || currentVideoTitle(),
        });
        response = await resolvePendingResponse(response);
    } catch (err) {
        response = { ok: false, error: String(err), errorKind: "unknown" };
    } finally {
        if (button) {
            button.classList.remove("is-busy");
            button.disabled = false;
            button.textContent = originalLabel || SUMMARY_BUTTON_LABEL;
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
    button.textContent = taskName;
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
        if (existing) existing.remove();
        return;
    }
    const videoId = currentWatchVideoId();
    if (!videoId) return;
    const renderedVideoId = renderedWatchVideoId();
    if (renderedVideoId && renderedVideoId !== videoId) {
        if (existing) existing.remove();
        return;
    }

    if (existing) {
        existing.dataset.videoId = videoId;
        if (!existing.disabled && !existing.classList.contains("is-busy")) {
            existing.textContent = SUMMARY_BUTTON_LABEL;
        }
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
    button.textContent = SUMMARY_BUTTON_LABEL;
    button.setAttribute("aria-label", "この動画を AI 要約");
    button.style.cssText =
        "margin:8px 0; padding:8px 14px; border:none; border-radius:10px; " +
        "background:#0a84ff; color:#fff; font:600 13px/1.2 system-ui,-apple-system,sans-serif; " +
        "cursor:pointer; min-height:36px;";
    button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const requestedVideoId = button.dataset.videoId || "";
        if (!requestedVideoId || transcriptRouteFailure(requestedVideoId)) return;
        automaticSummaryVideoId = requestedVideoId;
        requestSummary(button, requestedVideoId);
    });
    host.appendChild(button);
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

    const injectWatchButtonWithRetries = () => {
        const injectAndStart = () => {
            injectWatchSummaryButton();
            scheduleAutomaticSummary();
        };
        injectAndStart();
        setTimeout(injectAndStart, 400);
        setTimeout(injectAndStart, 1200);
    };

    const handleNavigationStart = () => {
        cancelTranscriptAttempt("youtube-navigation");
        clearInitialPauseTimers();
        lastMobilePageProbeKey = "";
        userAllowedPlaybackVideoId = "";
        userPlayIntentUntil = 0;
        automaticSummaryVideoId = "";
        const button = document.getElementById(WATCH_BUTTON_ID);
        if (button) button.remove();
        window.setTimeout(scheduleInitialPause, 0);
    };

    const handleNavigationReady = () => {
        injectWatchButtonWithRetries();
        scheduleInitialPause();
        scheduleMobilePageProbe();
    };

    injectWatchButtonWithRetries();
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
}

installPlaybackListeners();

if (document.body) {
    start();
} else {
    document.addEventListener("DOMContentLoaded", start, { once: true });
}
