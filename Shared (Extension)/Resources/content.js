// YouYakuTube content script
// YouTube のサムネイルに要約ボタンを重ね、クリックで Gemini 要約を表示する。
// API キーは扱わない（background 経由でネイティブへ委譲する）。

"use strict";

const DEV_BUILD = "dev-20260715-2230";
const PROCESSED_ATTR = "data-youyaku-attached";
const BUTTON_CLASS = "youyaku-summary-button";
const PANEL_ID = "youyaku-panel";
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

async function pollSummaryJob(jobId) {
    for (let i = 0; i < 140; i++) {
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

    let response;
    try {
        logEvent("summary-request", { videoId });
        response = await browser.runtime.sendMessage(payload);
        response = await resolvePendingResponse(response);
        logEvent("summary-response", { videoId, ok: !!(response && response.ok), errorKind: response && response.errorKind, sourceMode: response && response.sourceMode, cached: !!(response && response.cached) });
    } catch (err) {
        logEvent("summary-exception", { videoId, error: String(err) });
        response = { ok: false, error: String(err), errorKind: "unknown" };
    } finally {
        button.classList.remove("is-busy");
        button.disabled = false;
        button.textContent = originalLabel;
    }

    showPanel(response, { button, videoId });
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
            if (response && typeof response === "object") details.push(`keys=${Object.keys(response).join(",")}`);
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
        response = await browser.runtime.sendMessage({
            type: "summarize",
            videoId: ctx.videoId,
            url: canonicalWatchUrl(ctx.videoId),
            refresh: true,
            detail: !!opts.detail,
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

async function applyWatchPageFeatures() {
    const videoId = currentWatchVideoId();
    if (!videoId) return;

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

function start() {
    injectStyles();
    scanForThumbnails(document);
    applyWatchPageFeatures();

    // YouTube は画面遷移なしで一覧を差し替えるため、追加ノードを監視する。
    let scheduled = false;
    const pendingScanRoots = new Set();
    const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
                if (node && node.nodeType === Node.ELEMENT_NODE) {
                    pendingScanRoots.add(node);
                }
            }
        }
        if (scheduled) return;
        scheduled = true;
        // まとめて処理（DOM 変更の連続発火を間引く）。
        requestAnimationFrame(() => {
            scheduled = false;
            const roots = Array.from(pendingScanRoots);
            pendingScanRoots.clear();
            for (const root of roots.slice(0, 80)) {
                scanForThumbnails(root);
            }
            checkForUrlChange();
        });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("pointerdown", markUserPlaybackIntent, true);
    document.addEventListener("keydown", markUserPlaybackIntent, true);
    window.addEventListener("yt-navigate-finish", () => {
        lastKnownUrl = location.href;
        lastWatchFeatureKey = "";
        lastGeminiOpenClickVideoId = "";
        lastAutoSummaryClickVideoId = "";
        userAllowedPlaybackVideoId = "";
        applyWatchPageFeatures();
        setTimeout(applyWatchPageFeatures, 1000);
        setTimeout(applyWatchPageFeatures, 2500);
    });
    window.addEventListener("popstate", checkForUrlChange);
    window.addEventListener("resize", pauseAfterResizeIfNeeded);
    setInterval(checkForUrlChange, 500);
    setInterval(enforcePauseIfNeeded, 750);
}

if (document.body) {
    start();
} else {
    document.addEventListener("DOMContentLoaded", start, { once: true });
}
