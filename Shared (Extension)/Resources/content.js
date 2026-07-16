// YouYakuTube content script
// YouTube のサムネイルに要約ボタンを重ね、クリックで Gemini 要約を表示する。
// API キーは扱わない（background 経由でネイティブへ委譲する）。

"use strict";

const DEV_BUILD = "dev-20260716-dom-row-priority-v2";
const PROCESSED_ATTR = "data-youyaku-attached";
const BUTTON_CLASS = "youyaku-summary-button";
const PANEL_ID = "youyaku-panel";
const TRANSCRIPT_BUTTON_WAIT_MS = 2500;
const TRANSCRIPT_CONTENT_WAIT_MS = 12000;
const TRANSCRIPT_MIN_OBSERVE_MS = 1200;
const TRANSCRIPT_STABLE_MS = 800;
const isMobile = location.hostname === "m.youtube.com";
const PAGE_DEFAULTS = {
    autoOpenYouTubeGemini: true,
    autoClickYouTubeGeminiSummary: true,
    pauseOnWatchOpen: true,
};
let lastWatchFeatureKey = "";
let lastKnownUrl = location.href;
let userPlayIntentUntil = 0;
let userAllowedPlaybackVideoId = "";
let guardedVideo = null;
let guardedVideoId = "";
let lastGeminiOpenClickVideoId = "";
let lastAutoSummaryClickVideoId = "";
let cachedPageSettings = null;
const pendingWatchFeatureKeys = new Set();
let transcriptAttemptGeneration = 0;
let activeTranscriptAttempt = null;

// ---- 動画 ID 抽出（純粋関数） -------------------------------------------------

function extractVideoId(href) {
    if (!href) return null;
    let url;
    try {
        url = new URL(href, location.origin);
    } catch (_) {
        return null;
    }
    // watch?v=<id>
    const v = url.searchParams.get("v");
    if (v && /^[\w-]{11}$/.test(v)) return v;
    // /shorts/<id> または /embed/<id>
    const pathMatch = url.pathname.match(/\/(?:shorts|embed)\/([\w-]{11})/);
    if (pathMatch) return pathMatch[1];
    // youtu.be/<id>
    if (url.hostname === "youtu.be") {
        const id = url.pathname.slice(1, 12);
        if (/^[\w-]{11}$/.test(id)) return id;
    }
    return null;
}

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
            }
        }
    });
}

// ---- スタイル注入（新規 CSS ファイルを避け、JS から挿入） --------------------

function injectStyles() {
    if (document.getElementById("youyaku-styles")) return;
    const style = document.createElement("style");
    style.id = "youyaku-styles";
    style.textContent = `
.${BUTTON_CLASS} {
    position: absolute;
    right: 6px;
    bottom: 6px;
    z-index: 2000;
    min-width: 44px;
    min-height: 44px;
    padding: 4px 8px;
    border: none;
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.78);
    color: #fff;
    font: 600 12px/1.2 system-ui, -apple-system, sans-serif;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    opacity: 0;
    transition: opacity 0.15s ease;
}
*:hover > .${BUTTON_CLASS}, .${BUTTON_CLASS}:focus, .${BUTTON_CLASS}.is-busy { opacity: 1; }
.${BUTTON_CLASS}:hover { background: rgba(0, 0, 0, 0.92); }
.${BUTTON_CLASS}.is-busy { cursor: progress; }
.${BUTTON_CLASS}[disabled] { cursor: default; }

#${PANEL_ID} {
    position: fixed;
    z-index: 2147483000;
    width: min(380px, calc(100vw - 24px));
    max-height: min(70vh, 560px);
    overflow-y: auto;
    background-color: #fff;
    color: #111;
    border-radius: 14px;
    box-shadow: 0 8px 40px rgba(0, 0, 0, 0.32);
    padding: 16px;
    font: 14px/1.55 system-ui, -apple-system, sans-serif;
    color-scheme: light dark;
}
#${PANEL_ID}.is-sheet {
    left: 50%;
    transform: translateX(-50%);
    bottom: 0;
    width: 100vw;
    max-width: 100vw;
    border-radius: 14px 14px 0 0;
    max-height: 80vh;
}
#${PANEL_ID} h3 { margin: 0 0 8px; font-size: 15px; }
#${PANEL_ID} .youyaku-version { margin: -4px 0 8px; opacity: 0.5; font-size: 11px; font-variant-numeric: tabular-nums; }
#${PANEL_ID} h4 { margin: 14px 0 4px; font-size: 13px; opacity: 0.7; }
#${PANEL_ID} ul { margin: 4px 0; padding-left: 20px; }
#${PANEL_ID} li { margin: 3px 0; }
#${PANEL_ID} .youyaku-close {
    position: absolute; top: 8px; right: 10px;
    border: none; background: transparent; font-size: 20px; cursor: pointer;
    color: inherit; min-width: 44px; min-height: 44px;
}
#${PANEL_ID} .youyaku-actions {
    display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px;
}
#${PANEL_ID} .youyaku-actions button {
    flex: 1 1 auto; min-height: 40px; padding: 6px 10px;
    border: 1px solid rgba(128,128,128,0.4); border-radius: 8px;
    background: rgba(128,128,128,0.08); color: inherit; cursor: pointer; font-size: 13px;
}
#${PANEL_ID} .youyaku-timestamp { font-variant-numeric: tabular-nums; font-weight: 600; }
#${PANEL_ID} .youyaku-error { color: #d33; }
#${PANEL_ID} .youyaku-muted { opacity: 0.7; font-size: 12px; }
@media (prefers-color-scheme: dark) {
    #${PANEL_ID} { background-color: #1f1f1f; color: #f5f5f5; }
}
@media (hover: none), (pointer: coarse) {
    .${BUTTON_CLASS} { opacity: 1; }
}
`;
    (document.head || document.documentElement).appendChild(style);
}

// ---- ボタン挿入 --------------------------------------------------------------

function isThumbnailAnchor(anchor) {
    if (anchor.id === "thumbnail") return true;
    if (anchor.closest("ytd-thumbnail, ytd-rich-grid-media, ytd-video-renderer, ytm-media-item")) {
        return !!anchor.querySelector("img, yt-image, ytm-thumbnail-overlay-time-status-renderer");
    }
    const rect = anchor.getBoundingClientRect();
    return rect.width >= 96 && rect.height >= 54 && !!anchor.querySelector("img, yt-image");
}

function insertSummaryButton(anchor) {
    const videoId = extractVideoId(anchor.getAttribute("href"));
    if (!videoId || !isThumbnailAnchor(anchor)) return;
    if (anchor.getAttribute(PROCESSED_ATTR) === "1") return;
    anchor.setAttribute(PROCESSED_ATTR, "1");

    // ボタンを絶対配置するため、アンカーが基準になるようにする。
    const cs = getComputedStyle(anchor);
    if (cs.position === "static") {
        anchor.style.position = "relative";
    }

    const button = document.createElement("button");
    button.type = "button";
    button.className = BUTTON_CLASS;
    button.textContent = "YouYaku";
    button.setAttribute("aria-label", "この動画を AI 要約");
    button.dataset.videoId = videoId;

    const activate = (event) => {
        // 遷移・再生を抑止（キーボード操作の Enter/Space も含む）。
        event.preventDefault();
        event.stopPropagation();
        requestSummary(button, videoId, anchor);
    };
    button.addEventListener("click", activate);

    anchor.appendChild(button);
}

function scanForThumbnails(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const anchors = Array.from(scope.querySelectorAll(
        'a#thumbnail[href], a[href*="/watch?v="], a[href*="/shorts/"]'
    ));
    if (scope.matches && scope.matches('a#thumbnail[href], a[href*="/watch?v="], a[href*="/shorts/"]')) {
        anchors.push(scope);
    }
    anchors.forEach(insertSummaryButton);
}

// ---- 要約リクエスト ----------------------------------------------------------

function nearestVideoTitle(anchor) {
    // 近傍の動画タイトル要素を探す（ベストエフォート）。
    let node = anchor;
    for (let i = 0; i < 6 && node; i++) {
        node = node.parentElement;
        if (!node) break;
        const el = node.querySelector(
            "#video-title, .yt-lockup-metadata-view-model__title, h3 a"
        );
        if (el && el.textContent.trim()) return el.textContent.trim();
    }
    return "";
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function balancedJsonAfter(text, marker) {
    const markerIndex = text.indexOf(marker);
    if (markerIndex < 0) return null;
    const start = text.indexOf("{", markerIndex);
    if (start < 0) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === "\\") {
                escaped = true;
            } else if (ch === "\"") {
                inString = false;
            }
            continue;
        }
        if (ch === "\"") {
            inString = true;
        } else if (ch === "{") {
            depth++;
        } else if (ch === "}") {
            depth--;
            if (depth === 0) return text.slice(start, i + 1);
        }
    }
    return null;
}

function captionTracksFromPlayer(player) {
    return player &&
        player.captions &&
        player.captions.playerCaptionsTracklistRenderer &&
        Array.isArray(player.captions.playerCaptionsTracklistRenderer.captionTracks)
        ? player.captions.playerCaptionsTracklistRenderer.captionTracks
        : [];
}

function extractCaptionTracksFromScripts() {
    for (const script of document.scripts) {
        const text = script.textContent || "";
        if (!text.includes("ytInitialPlayerResponse")) continue;
        const jsonText = balancedJsonAfter(text, "ytInitialPlayerResponse");
        if (!jsonText) continue;
        try {
            const tracks = captionTracksFromPlayer(JSON.parse(jsonText));
            if (tracks.length) return tracks;
        } catch (_) {}
    }
    return [];
}

function extractCaptionTracksFromPageContext() {
    return new Promise((resolve) => {
        const requestId = `youyaku-caption-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const cleanup = () => {
            window.removeEventListener(requestId, receive);
            script.remove();
        };
        const timer = setTimeout(() => {
            cleanup();
            resolve([]);
        }, 800);
        const receive = (event) => {
            clearTimeout(timer);
            cleanup();
            try {
                const player = JSON.parse(event.detail || "{}");
                resolve(captionTracksFromPlayer(player));
            } catch (_) {
                resolve([]);
            }
        };
        const script = document.createElement("script");
        script.textContent = `
(() => {
    const player = window.ytInitialPlayerResponse ||
        (window.ytplayer && window.ytplayer.config && window.ytplayer.config.args &&
            JSON.parse(window.ytplayer.config.args.raw_player_response || "{}")) ||
        {};
    window.dispatchEvent(new CustomEvent(${JSON.stringify(requestId)}, { detail: JSON.stringify(player) }));
})();
`;
        window.addEventListener(requestId, receive, { once: true });
        (document.documentElement || document.head).appendChild(script);
    });
}

async function extractCaptionTracksFromPage() {
    const fromContext = await extractCaptionTracksFromPageContext();
    if (fromContext.length) return fromContext;
    return extractCaptionTracksFromScripts();
}

function captionUrlWithFormat(baseUrl, format, targetLanguage = "") {
    const url = new URL(baseUrl);
    if (format !== "original") {
        url.searchParams.set("fmt", format);
    }
    if (targetLanguage) {
        url.searchParams.set("tlang", targetLanguage);
    }
    return url.toString();
}

async function fetchCaptionTextFromPage(tracks, language = "ja") {
    const attempts = [];
    const formats = ["json3", "original", "srv3", "vtt"];
    const desiredLanguage = String(language || "ja").toLowerCase();
    for (const track of Array.isArray(tracks) ? tracks : []) {
        if (!track || !track.baseUrl) continue;
        const targetLanguage = track.isTranslatable && String(track.languageCode || "").toLowerCase() !== desiredLanguage
            ? desiredLanguage
            : "";
        const variants = targetLanguage ? ["direct", `tlang:${targetLanguage}`] : ["direct"];
        for (const variant of variants) {
            for (const format of formats) {
                if (format === "original" && variant !== "direct") continue;
            try {
                const response = await fetch(captionUrlWithFormat(
                    track.baseUrl,
                    format,
                    variant.startsWith("tlang:") ? targetLanguage : ""
                ), { credentials: "include" });
                const contentType = response.headers.get("content-type") || "";
                const text = response.ok ? await response.text() : "";
                attempts.push({
                    format,
                    variant,
                    httpStatus: response.status,
                    contentType,
                    responseLength: text.length,
                    languageCode: track.languageCode || "",
                    kind: track.kind || "",
                });
                if (response.ok && text.trim()) {
                    return { ok: true, text, attempts, format, contentType, languageCode: track.languageCode || "", kind: track.kind || "" };
                }
            } catch (err) {
                attempts.push({
                    format,
                    variant,
                    error: String(err).slice(0, 160),
                    languageCode: track.languageCode || "",
                    kind: track.kind || "",
                });
            }
            }
        }
    }
    return { ok: false, reason: "page-caption-text-empty", attempts };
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

function clickFirstButtonMatching(pattern) {
    const button = visibleButtons().find((el) => pattern.test(elementLabel(el)));
    if (!button) return "";
    button.click();
    return elementLabel(button).slice(0, 120);
}

function buttonLabelSamples(pattern, limit = 12) {
    return visibleButtons()
        .map(elementLabel)
        .filter((label) => label && (!pattern || pattern.test(label)))
        .slice(0, limit);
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

async function runTranscriptAttempt(expectedVideoId, generation, signal) {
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
    if (routeFailure) return { ok: false, reason: routeFailure, attempts, scrollDelta: window.scrollY - startedScrollY };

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
function fetchTranscriptFromPageDom(expectedVideoId = currentWatchVideoId() || "") {
    if (activeTranscriptAttempt && activeTranscriptAttempt.videoId === expectedVideoId) {
        return activeTranscriptAttempt.promise;
    }
    cancelTranscriptAttempt("superseded");
    const generation = transcriptAttemptGeneration;
    const controller = new AbortController();
    const promise = runTranscriptAttempt(expectedVideoId, generation, controller.signal)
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

browser.runtime.onMessage.addListener((request) => {
    if (!request) return;
    if (request.type === "getYouYakuCaptionTracks") {
        return extractCaptionTracksFromPage().then((tracks) => ({
            ok: tracks.length > 0,
            tracks,
            trackCount: tracks.length,
            videoId: currentWatchVideoId() || extractVideoId(location.href) || "",
            url: location.href,
            reason: tracks.length ? "" : "page-caption-tracks-not-found",
            contentBuild: DEV_BUILD,
        }));
    }
    if (request.type === "fetchYouYakuCaptionText") {
        return fetchCaptionTextFromPage(request.tracks, request.language).then((response) => ({
            ...response,
            videoId: currentWatchVideoId() || extractVideoId(location.href) || "",
            url: location.href,
            contentBuild: DEV_BUILD,
        }));
    }
    if (request.type === "fetchYouYakuTranscriptDom") {
        const expectedVideoId = request.videoId || currentWatchVideoId() || "";
        return fetchTranscriptFromPageDom(expectedVideoId).then((response) => ({
            ...response,
            videoId: currentWatchVideoId() || extractVideoId(location.href) || "",
            url: location.href,
            contentBuild: DEV_BUILD,
        }));
    }
});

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

async function requestSummary(button, videoId, anchor) {
    if (button.classList.contains("is-busy")) return;
    logEvent("summary-button-click", { videoId, title: nearestVideoTitle(anchor) });
    // 200ms 以内に進捗表示（同期的に即時切替）。
    button.classList.add("is-busy");
    button.disabled = true;
    const originalLabel = button.textContent;
    button.textContent = "…";

    const payload = {
        type: "summarize",
        videoId,
        url: canonicalWatchUrl(videoId),
        title: nearestVideoTitle(anchor),
    };

    // watch ページ上ではこの content script 自身が文字起こしを取得し payload に載せる。
    let response;
    try {
        const dom = await fetchTranscriptFromPageDom(videoId);
        logEvent("inline-transcript", { videoId, ok: !!(dom && dom.ok), lineCount: (dom && dom.lineCount) || 0, reason: (dom && dom.reason) || "", source: (dom && dom.source) || "", quality: (dom && dom.quality) || null, segmentCount: (dom && dom.segmentCount) || 0, scrollDelta: (dom && dom.scrollDelta) || 0, engagementPanels: (dom && dom.engagementPanels) || [], attempts: (dom && dom.attempts) || [], panelProbe: (dom && dom.panelProbe) || null });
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
            logEvent("summary-response", { videoId, ok: !!(response && response.ok), errorKind: response && response.errorKind, sourceMode: response && response.sourceMode, cached: !!(response && response.cached) });
        }
    } catch (err) {
        logEvent("summary-exception", { videoId, error: String(err) });
        response = { ok: false, error: String(err), errorKind: "unknown" };
    } finally {
        button.classList.remove("is-busy");
        button.disabled = false;
        button.textContent = originalLabel;
    }

    showPanel(response, { button, videoId, transcript: payload.transcript || "" });
}

// ---- 結果パネル --------------------------------------------------------------

function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "AI 要約");
    document.body.appendChild(panel);

    // パネル外クリックで閉じる。
    document.addEventListener("click", (e) => {
        if (!panel.contains(e.target) && !e.target.classList.contains(BUTTON_CLASS)) {
            panel.style.display = "none";
        }
    });
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") panel.style.display = "none";
    });
    return panel;
}

function positionPanel(panel, button) {
    if (isMobile) {
        panel.classList.add("is-sheet");
        return;
    }
    panel.classList.remove("is-sheet");
    const rect = button.getBoundingClientRect();
    const width = Math.min(380, window.innerWidth - 24);
    let left = rect.right - width;
    left = Math.max(12, Math.min(left, window.innerWidth - width - 12));
    let top = rect.bottom + 8;
    if (top + 320 > window.innerHeight) {
        top = Math.max(12, rect.top - 8 - Math.min(320, window.innerHeight * 0.6));
    }
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
}

function escapeHtml(s) {
    return String(s == null ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function renderSummaryHtml(data) {
    let html = "";
    if (data.summary) {
        html += `<h4>概要</h4><p>${escapeHtml(data.summary)}</p>`;
    }
    if (Array.isArray(data.key_points) && data.key_points.length) {
        html += `<h4>重要ポイント</h4><ul>`;
        for (const p of data.key_points) html += `<li>${escapeHtml(p)}</li>`;
        html += `</ul>`;
    }
    if (Array.isArray(data.watch_sections) && data.watch_sections.length) {
        html += `<h4>視聴すべき箇所</h4><ul>`;
        for (const s of data.watch_sections) {
            const ts = s.timestamp ? `<span class="youyaku-timestamp">${escapeHtml(s.timestamp)}</span> ` : "";
            html += `<li>${ts}${escapeHtml(s.reason || "")}</li>`;
        }
        html += `</ul>`;
    }
    if (data.source_mode) {
        html += `<p class="youyaku-muted">source: ${escapeHtml(data.source_mode)}</p>`;
    }
    return html;
}

function showPanel(response, ctx) {
    logEvent("summary-panel-show", { videoId: ctx && ctx.videoId, ok: !!(response && response.ok), errorKind: response && response.errorKind, sourceMode: response && response.sourceMode });
    injectStyles();
    const panel = ensurePanel();
    panel.style.display = "block";
    positionPanel(panel, ctx.button);

    let bodyHtml = "";
    let plainForCopy = "";

    if (response && response.ok) {
        let data = null;
        try { data = JSON.parse(response.text); } catch (_) { data = null; }
        if (data && typeof data === "object") {
            bodyHtml = renderSummaryHtml(data);
            plainForCopy = response.text;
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
        <button class="youyaku-close" aria-label="閉じる">&times;</button>
        <h3>AI 要約</h3>
        <p class="youyaku-version">${escapeHtml(DEV_BUILD)}</p>
        <div class="youyaku-body">${bodyHtml}</div>
        <div class="youyaku-actions"></div>
    `;

    panel.querySelector(".youyaku-close").addEventListener("click", () => {
        panel.style.display = "none";
    });

    buildActions(panel.querySelector(".youyaku-actions"), ctx, plainForCopy);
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
            return `<p class="youyaku-error">要約に必要な字幕を取得できませんでした。</p>
                    <p class="youyaku-muted">${partial
                        ? "文字起こしパネルは見つかりましたが、完全な字幕として読み取れませんでした。ページを再読み込みして再試行してください。"
                        : "YouTube の文字起こしが利用できる動画で、ページを再読み込みして再試行してください。"}</p>`;
        }
        case "unavailable-video": {
            const detail = response && response.error ? `<p class="youyaku-muted">${escapeHtml(response.error)}</p>` : "";
            return `<p class="youyaku-error">この動画は URL 直接要約の対象外です（非公開・限定公開の可能性）。</p>${detail}`;
        }
        case "network":
            return `<p class="youyaku-error">ネットワークに接続できませんでした。</p>
                    <p class="youyaku-muted">接続を確認して「再生成」で再試行してください。</p>`;
        default: {
            const details = [];
            if (response && response.httpStatus) details.push(`HTTP ${response.httpStatus}`);
            if (response && response.error) details.push(response.error);
            if (response && response.raw && !details.length) details.push(response.raw);
            if (response && response.contentBuild) details.push(response.contentBuild);
            if (response && response.nativeBuild) details.push(response.nativeBuild);
            if (response && response.backgroundBuild) details.push(response.backgroundBuild);
            return `<p class="youyaku-error">要約を取得できませんでした。</p>
                    <p class="youyaku-muted">${escapeHtml(details.join(" / ") || "不明なエラー")}</p>`;
        }
    }
}

function buildActions(container, ctx, plainForCopy) {
    const mk = (label, handler) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.addEventListener("click", handler);
        return b;
    };

    container.appendChild(mk("動画を開く", () => {
        window.open(canonicalWatchUrl(ctx.videoId), "_blank", "noopener");
    }));

    if (plainForCopy) {
        container.appendChild(mk("コピー", async (e) => {
            try {
                await navigator.clipboard.writeText(plainForCopy);
                e.target.textContent = "コピー済み";
            } catch (_) {
                e.target.textContent = "コピー失敗";
            }
        }));
    }

    container.appendChild(mk("再生成", () => {
        requestSummaryRefresh(ctx);
    }));

    container.appendChild(mk("詳細な要約", () => {
        requestSummaryRefresh(ctx, { detail: true });
    }));
}

async function requestSummaryRefresh(ctx, opts = {}) {
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.querySelector(".youyaku-body").innerHTML = `<p class="youyaku-muted">生成中…</p>`;
    let response;
    try {
        if (!ctx.transcript) {
            const dom = await fetchTranscriptFromPageDom(ctx.videoId);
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
        response = await browser.runtime.sendMessage({
            type: "summarize",
            videoId: ctx.videoId,
            url: canonicalWatchUrl(ctx.videoId),
            refresh: true,
            detail: !!opts.detail,
            transcript: ctx.transcript || "",
        });
        response = await resolvePendingResponse(response);
    } catch (err) {
        response = { ok: false, error: String(err), errorKind: "unknown" };
    }
    showPanel(response, ctx);
}

// ---- YouTube 動画ページ補助 --------------------------------------------------

function currentWatchVideoId() {
    if (location.pathname !== "/watch") return null;
    const id = new URL(location.href).searchParams.get("v");
    return id && /^[\w-]{11}$/.test(id) ? id : null;
}

function pauseCurrentVideo() {
    const video = document.querySelector("video");
    let didPause = false;
    if (video) {
        if (!video.paused) {
            video.pause();
            didPause = true;
        }
        video.autoplay = false;
        video.removeAttribute("autoplay");
    }

    const playButton = document.querySelector("button.ytp-play-button");
    const label = playButton ? elementLabel(playButton) : "";
    if (playButton && /一時停止|Pause/i.test(label)) {
        activateElement(playButton);
        didPause = true;
    }
    return !!video || didPause;
}

function userRecentlyRequestedPlayback() {
    return Date.now() < userPlayIntentUntil;
}

function markUserPlaybackIntent(event) {
    const target = event.target;
    if (!target || typeof target.closest !== "function") return;
    const inPlayer = target.closest(".html5-video-player") ||
        target.closest("button.ytp-play-button") ||
        target.tagName === "VIDEO";
    if (!inPlayer) return;

    userPlayIntentUntil = Date.now() + 2500;
    const videoId = currentWatchVideoId();
    if (videoId) {
        userAllowedPlaybackVideoId = videoId;
        logEvent("user-playback-intent", { videoId });
    }
}

function guardVideoAgainstUnexpectedPlayback(videoId) {
    const video = document.querySelector("video");
    if (!video) return;
    if (guardedVideo === video && guardedVideoId === videoId) return;
    guardedVideo = video;
    guardedVideoId = videoId;
    video.addEventListener("play", () => {
        if (currentWatchVideoId() !== videoId) return;
        if (userAllowedPlaybackVideoId === videoId || userRecentlyRequestedPlayback()) return;
        window.setTimeout(() => {
            if (currentWatchVideoId() === videoId &&
                userAllowedPlaybackVideoId !== videoId &&
                !userRecentlyRequestedPlayback()) {
                logEvent("unexpected-playback-paused", { videoId });
                pauseCurrentVideo();
            }
        }, 0);
    }, true);
}

async function pauseVideoForAWhile(videoId) {
    for (let i = 0; i < 20; i++) {
        if (currentWatchVideoId() !== videoId || userAllowedPlaybackVideoId === videoId) return;
        pauseCurrentVideo();
        await delay(250);
    }
}

function visibleElement(el) {
    if (!el || el.closest("#youyaku-panel")) return false;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < window.innerHeight &&
        rect.left < window.innerWidth &&
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.opacity !== "0";
}

function elementLabel(el) {
    return [
        el.getAttribute("aria-label") || "",
        el.getAttribute("title") || "",
        el.textContent || "",
    ].join(" ").replace(/\s+/g, " ").trim();
}

function findYouTubeGeminiAskButton() {
    const dedicated = Array.from(document.querySelectorAll(
        "button-view-model.ytd-menu-renderer.you-chat-entrypoint-button button, " +
        "button-view-model.you-chat-entrypoint-button button, " +
        "button.ytSpecButtonShapeHost"
    )).find((button) => visibleElement(button) && /質問する|この動画について質問|Ask/i.test(elementLabel(button)));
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
            const button = el.matches("button, [role='button'], a")
                ? el
                : el.querySelector("button, [role='button'], a");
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

    return Array.from(document.querySelectorAll(
        "ytd-engagement-panel-section-list-renderer, #secondary, #below, #primary"
    )).find((el) => visibleElement(el) && elementLabel(el).includes("この動画について質問する")) || null;
}

function youTubeGeminiPanelContainer(root) {
    return root && root.closest
        ? root.closest("ytd-engagement-panel-section-list-renderer") || root
        : root;
}

function youTubeGeminiPanelIsExpanded(root) {
    const panel = youTubeGeminiPanelContainer(root);
    if (!panel) return false;
    const visibility = panel.getAttribute("visibility");
    return !visibility || visibility === "ENGAGEMENT_PANEL_VISIBILITY_EXPANDED";
}

function youTubeGeminiPanelIsBusy(root) {
    const panel = youTubeGeminiPanelContainer(root);
    if (!panel) return false;
    return Array.from(panel.querySelectorAll('[aria-busy="true"]')).some(visibleElement);
}

function elementDisabled(el) {
    return el.disabled === true ||
        el.getAttribute("disabled") != null ||
        el.getAttribute("aria-disabled") === "true" ||
        el.getAttribute("data-disabled") === "true";
}

function youtubeGeminiPanelLooksOpen() {
    const root = findYouTubeGeminiRoot();
    if (root) return youTubeGeminiPanelIsExpanded(root);
    return Array.from(document.querySelectorAll("h1, h2, h3, [role='heading']"))
        .some((el) => visibleElement(el) && elementLabel(el).includes("この動画について質問する"));
}

function youtubeGeminiPanelReadyForAction() {
    const root = findYouTubeGeminiRoot();
    return !!root && youTubeGeminiPanelIsExpanded(root) && !youTubeGeminiPanelIsBusy(root);
}

function findYouTubeGeminiChipButton() {
    // YouTube は要約チップの CSS クラスを yt* → ytw* へ変更済み（中間タグ yt-chip-cloud-chip-renderer も廃止）。
    // プレフィックスの再変更に備え、クラス名は部分一致で拾う。
    const chips = Array.from(document.querySelectorAll(
        'you-chat-chips-data button, button[class*="YouChatChipsDataChip"]'
    ));
    const usable = chips.filter((button) => {
        if (!youtubeGeminiPanelReadyForAction() || !visibleElement(button) || elementDisabled(button)) return false;
        const label = elementLabel(button);
        return /動画を要約|動画の要約|要約して|要約|summar/i.test(label);
    });
    return usable[0] || null;
}

function youTubeGeminiPanelRect() {
    const root = findYouTubeGeminiRoot();
    if (root) return root.getBoundingClientRect();

    const heading = Array.from(document.querySelectorAll("h1, h2, h3, [role='heading']"))
        .find((el) => visibleElement(el) && elementLabel(el).includes("この動画について質問する"));
    if (!heading) return null;
    const headingRect = heading.getBoundingClientRect();
    let node = heading.parentElement;
    for (let i = 0; i < 8 && node; i++) {
        const rect = node.getBoundingClientRect();
        if (rect.left <= headingRect.left + 4 &&
            rect.right >= headingRect.right - 4 &&
            rect.height > 180 &&
            rect.width > 260) {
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
    if (root && root.contains(el)) {
        return youTubeGeminiPanelIsExpanded(root);
    }

    const panelRect = youTubeGeminiPanelRect();
    if (!panelRect) return false;
    const rect = el.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    return centerX >= panelRect.left &&
        centerX <= panelRect.right &&
        centerY >= panelRect.top &&
        centerY <= panelRect.bottom;
}

function findYouTubeGeminiSummaryButton() {
    const chip = findYouTubeGeminiChipButton();
    if (chip) return chip;

    const candidates = Array.from(document.querySelectorAll(
        'button, [role="button"], ytd-button-renderer, yt-button-shape, tp-yt-paper-button'
    )).filter((el) => youtubeGeminiPanelReadyForAction() && isInYouTubeGeminiPanel(el) && !elementDisabled(el));

    const usable = candidates.filter((el) => {
        const label = elementLabel(el);
        if (!label) return false;
        if (label.includes("閉じる") || label.includes("Gemini に質問する") || label.includes("質問を入力")) return false;
        return true;
    });

    const exact = usable.find((el) => /動画を要約|動画の要約|要約して/.test(elementLabel(el)));
    if (exact) return exact.matches("button, [role='button']") ? exact : exact.querySelector("button, [role='button']") || exact;

    const summaryLike = usable.find((el) => /要約|summar/i.test(elementLabel(el)));
    if (summaryLike) return summaryLike.matches("button, [role='button']") ? summaryLike : summaryLike.querySelector("button, [role='button']") || summaryLike;

    const textMatches = Array.from(document.querySelectorAll("body *"))
        .filter((el) => {
            if (!isInYouTubeGeminiPanel(el)) return false;
            const label = elementLabel(el);
            return /動画を要約|動画の要約|要約して|要約|summar/i.test(label) &&
                !/閉じる|Gemini に質問する|質問を入力/.test(label);
        });

    for (const el of textMatches) {
        const clickable = el.closest("button, [role='button'], a, ytd-button-renderer, yt-button-shape, tp-yt-paper-button");
        if (clickable && visibleElement(clickable) && !elementDisabled(clickable)) return clickable;
        if (el.getAttribute("tabindex") != null) return el;
    }
    return null;
}

function activateElement(el) {
    try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (_) {}
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
        el.dispatchEvent(new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            view: window,
        }));
    }
    el.click();
}

function findYouTubeGeminiTextbox() {
    const candidates = Array.from(document.querySelectorAll(
        'textarea, input[type="text"], [contenteditable="true"], [role="textbox"]'
    )).filter((el) => youtubeGeminiPanelReadyForAction() && isInYouTubeGeminiPanel(el) && !elementDisabled(el));
    return candidates.find((el) => {
        const label = elementLabel(el);
        return /質問|入力|Ask|ask/i.test(label) || el.matches("textarea, input, [contenteditable='true']");
    }) || null;
}

function setTextInputValue(el, text) {
    el.focus();
    el.dispatchEvent(new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: text,
    }));
    if (el.matches("textarea, input")) {
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) {
            setter.call(el, text);
        } else {
            el.value = text;
        }
    } else {
        el.textContent = text;
    }
    el.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: text,
    }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
}

function findYouTubeGeminiSendButton() {
    const candidates = Array.from(document.querySelectorAll(
        'button, [role="button"], yt-icon-button, ytd-button-renderer, yt-button-shape, tp-yt-paper-button'
    )).filter((el) => youtubeGeminiPanelReadyForAction() && isInYouTubeGeminiPanel(el) && !elementDisabled(el));
    return candidates.find((el) => {
        const label = elementLabel(el);
        return /Gemini に質問する|送信|send|submit/i.test(label);
    }) || candidates.find((el) => {
        const label = elementLabel(el);
        if (label) return false;
        const textbox = findYouTubeGeminiTextbox();
        if (!textbox) return false;
        const textboxRect = textbox.getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        const centerY = rect.top + rect.height / 2;
        return rect.width <= 72 &&
            rect.height <= 72 &&
            rect.left >= textboxRect.right - 8 &&
            centerY >= textboxRect.top - 24 &&
            centerY <= textboxRect.bottom + 24;
    }) || null;
}

function geminiReadySignature() {
    const panelRect = youTubeGeminiPanelRect();
    const chip = findYouTubeGeminiChipButton();
    if (chip) return `chip::${elementLabel(chip)}`;
    if (!panelRect) return "";
    const buttonLabels = Array.from(document.querySelectorAll(
        'button, [role="button"], ytd-button-renderer, yt-button-shape, tp-yt-paper-button'
    ))
        .filter(isInYouTubeGeminiPanel)
        .map(elementLabel)
        .filter(Boolean)
        .join("|");
    const textbox = findYouTubeGeminiTextbox();
    return [
        Math.round(panelRect.left),
        Math.round(panelRect.top),
        textbox ? "textbox" : "no-textbox",
        buttonLabels,
    ].join("::");
}

async function waitForYouTubeGeminiPanelReady(videoId) {
    let previous = "";
    let stableCount = 0;
    for (let i = 0; i < 36; i++) {
        if (currentWatchVideoId() !== videoId) return false;
        if (!youtubeGeminiPanelLooksOpen()) {
            previous = "";
            stableCount = 0;
            await delay(500);
            continue;
        }
        const hasAction = !!findYouTubeGeminiSummaryButton() || !!findYouTubeGeminiTextbox();
        const signature = geminiReadySignature();
        if (hasAction && signature && signature === previous) {
            stableCount += 1;
            if (stableCount >= 2) return true;
        } else {
            stableCount = 0;
            previous = signature;
        }
        await delay(500);
    }
    return !!findYouTubeGeminiSummaryButton() || !!findYouTubeGeminiTextbox();
}

async function submitYouTubeGeminiPrompt(videoId, prompt) {
    if (lastAutoSummaryClickVideoId === videoId) return true;
    const textbox = findYouTubeGeminiTextbox();
    if (!textbox) return false;
    logEvent("youtube-gemini-prompt-fill", { videoId, prompt });
    setTextInputValue(textbox, prompt);
    await delay(250);

    const sendButton = findYouTubeGeminiSendButton();
    if (sendButton) {
        logEvent("youtube-gemini-prompt-send-click", { videoId, label: elementLabel(sendButton) });
        activateElement(sendButton);
        lastAutoSummaryClickVideoId = videoId;
        return true;
    }

    for (const type of ["keydown", "keypress", "keyup"]) {
        textbox.dispatchEvent(new KeyboardEvent(type, {
            bubbles: true,
            cancelable: true,
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            which: 13,
        }));
    }
    logEvent("youtube-gemini-prompt-enter", { videoId });
    lastAutoSummaryClickVideoId = videoId;
    return true;
}

async function openYouTubeGeminiPanel(videoId) {
    for (let i = 0; i < 36; i++) {
        if (currentWatchVideoId() !== videoId) return false;
        if (youtubeGeminiPanelLooksOpen()) {
            if (lastGeminiOpenClickVideoId === videoId || findYouTubeGeminiSummaryButton()) return true;
        }
        const button = findYouTubeGeminiAskButton();
        if (button) {
            lastGeminiOpenClickVideoId = videoId;
            logEvent("youtube-gemini-open-click", { videoId, label: elementLabel(button) });
            activateElement(button);
            return true;
        }
        await delay(500);
    }
    logEvent("youtube-gemini-open-failed", {
        videoId,
        panelOpen: youtubeGeminiPanelLooksOpen(),
        rootFound: !!findYouTubeGeminiRoot(),
        askButtonCount: Array.from(document.querySelectorAll("button, [role='button']"))
            .filter((el) => /質問する|この動画について質問|Ask/i.test(elementLabel(el))).length,
    });
    return false;
}

async function clickYouTubeGeminiSummary(videoId) {
    if (lastAutoSummaryClickVideoId === videoId) return true;
    await waitForYouTubeGeminiPanelReady(videoId);
    for (let i = 0; i < 24; i++) {
        if (currentWatchVideoId() !== videoId) return false;
        if (lastAutoSummaryClickVideoId === videoId) return true;
        if (!youtubeGeminiPanelLooksOpen()) {
            await delay(400);
            continue;
        }
        const button = findYouTubeGeminiSummaryButton();
        if (button) {
            lastAutoSummaryClickVideoId = videoId;
            logEvent("youtube-gemini-summary-click", { videoId, label: elementLabel(button) });
            activateElement(button);
            return true;
        }
        await delay(700);
    }
    logEvent("youtube-gemini-summary-failed", {
        videoId,
        panelOpen: youtubeGeminiPanelLooksOpen(),
        ready: youtubeGeminiPanelReadyForAction(),
        rootFound: !!findYouTubeGeminiRoot(),
        summaryButtonFound: !!findYouTubeGeminiSummaryButton(),
        textboxFound: !!findYouTubeGeminiTextbox(),
    });
    return false;
}

async function keepOpeningYouTubeGeminiPanel(videoId) {
    for (let i = 0; i < 4; i++) {
        if (currentWatchVideoId() !== videoId) return;
        if (youtubeGeminiPanelLooksOpen() && lastGeminiOpenClickVideoId === videoId) return;
        await openYouTubeGeminiPanel(videoId);
        await delay(1200);
    }
}

const WATCH_BUTTON_ID = "youyaku-watch-button";

// watch ページに「この動画を要約」ボタンを注入する（②字幕要約の起動点）。
// このボタン経由なら background は sender.tab.id を使い、この watch タブの
// DOM 文字起こしパネルから字幕を取得できる。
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
    button.textContent = "YouYaku 要約";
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
        requestSummary(button, requestedVideoId, null);
    });
    host.appendChild(button);
    logEvent("watch-summary-button-inserted", { videoId });
}

async function applyWatchPageFeatures() {
    const videoId = currentWatchVideoId();
    if (!videoId) return;

    injectWatchSummaryButton();

    const settings = await loadPageSettings();
    const key = [
        videoId,
        settings.autoOpenYouTubeGemini ? "gemini" : "no-gemini",
        settings.autoClickYouTubeGeminiSummary ? "summary" : "no-summary",
        settings.pauseOnWatchOpen ? "pause" : "play",
    ].join(":");
    if (key === lastWatchFeatureKey || pendingWatchFeatureKeys.has(key)) return;
    pendingWatchFeatureKeys.add(key);
    lastWatchFeatureKey = key;
    logEvent("watch-features-apply", { videoId, settings });

    try {
        if (settings.pauseOnWatchOpen) {
            guardVideoAgainstUnexpectedPlayback(videoId);
            pauseVideoForAWhile(videoId);
        }
        if (settings.autoOpenYouTubeGemini) {
            keepOpeningYouTubeGeminiPanel(videoId).then(() => {
                if (settings.autoClickYouTubeGeminiSummary && lastAutoSummaryClickVideoId !== videoId) {
                    clickYouTubeGeminiSummary(videoId);
                }
            });
        }
    } finally {
        window.setTimeout(() => pendingWatchFeatureKeys.delete(key), 5000);
    }
}

function checkForUrlChange() {
    if (location.href === lastKnownUrl) return;
    lastKnownUrl = location.href;
    lastWatchFeatureKey = "";
    lastGeminiOpenClickVideoId = "";
    lastAutoSummaryClickVideoId = "";
    userAllowedPlaybackVideoId = "";
    setTimeout(applyWatchPageFeatures, 250);
    setTimeout(applyWatchPageFeatures, 1000);
    setTimeout(applyWatchPageFeatures, 2500);
}

async function pauseAfterResizeIfNeeded() {
    const videoId = currentWatchVideoId();
    if (!videoId) return;
    const settings = await loadPageSettings();
    if (!settings.pauseOnWatchOpen || userRecentlyRequestedPlayback() || userAllowedPlaybackVideoId === videoId) return;
    pauseVideoForAWhile(videoId);
}

async function enforcePauseIfNeeded() {
    const videoId = currentWatchVideoId();
    if (!videoId || userRecentlyRequestedPlayback() || userAllowedPlaybackVideoId === videoId) return;
    const settings = await loadPageSettings();
    if (!settings.pauseOnWatchOpen) return;
    guardVideoAgainstUnexpectedPlayback(videoId);
    pauseCurrentVideo();
}

// ---- 起動と DOM 監視 ---------------------------------------------------------

// ②（watch ページの字幕要約）に集中するため、YouTube ページ負荷の大きい機能は
// 無効化している。以下は意図的に停止（関数定義は残置。将来復帰可能）:
//   - サムネイル要約ボタン挿入（scanForThumbnails）
//   - 全 DOM サブツリー監視の MutationObserver
//   - YouTube 純正 Gemini パネルの自動表示・自動要約（applyWatchPageFeatures）
//   - 自動再生抑制（pause 系）と各種 setInterval / resize / pointer 監視
// 有効なのは watch ページへの「YouYaku 要約」ボタン注入のみ。
function start() {
    injectStyles();

    const injectWatchButtonWithRetries = () => {
        injectWatchSummaryButton();
        setTimeout(injectWatchSummaryButton, 400);
        setTimeout(injectWatchSummaryButton, 1200);
    };

    const handleNavigationStart = () => {
        cancelTranscriptAttempt("youtube-navigation");
        const button = document.getElementById(WATCH_BUTTON_ID);
        if (button) button.remove();
    };

    injectWatchButtonWithRetries();
    // yt-navigate-finish 時点では URL と ytd-watch-flexy の video-id がずれることがある。
    // page-data-updated でも再確認し、両者が一致した場合だけボタンを注入する。
    window.addEventListener("yt-navigate-start", handleNavigationStart);
    window.addEventListener("yt-navigate-finish", injectWatchButtonWithRetries);
    window.addEventListener("yt-page-data-updated", injectWatchButtonWithRetries);
    window.addEventListener("popstate", () => {
        handleNavigationStart();
        injectWatchButtonWithRetries();
    });
}

if (document.body) {
    start();
} else {
    document.addEventListener("DOMContentLoaded", start, { once: true });
}
