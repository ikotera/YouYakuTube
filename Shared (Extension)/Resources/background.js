// YouYakuTube background service worker
// 責務: 要約リクエストの受付・重複排除・キャッシュ・ネイティブ通信。
// API キーは扱わない（ネイティブハンドラが Keychain から読む）。

"use strict";

const BACKGROUND_BUILD = "bg-20260715-2225";
const LOG_KEY = "youyaku:logs";
const MAX_LOGS = 500;
const LOG_MIRROR_BATCH_SIZE = 20;
const LOG_MIRROR_DELAY_MS = 1200;
let logMirrorQueue = [];
let logMirrorTimer = 0;
let logMirrorFailureLogged = false;
let logMirrorSuccessLogged = false;
let logGeneration = 0;

const DEFAULTS = {
    geminiModel: "gemini-3.5-flash",
    promptVersion: "v1",
    language: "ja",
    cacheEnabled: true,
    cacheTtlHours: 24,
    customPrompt: "",
};

const DEFAULT_INSTRUCTION =
    "あなたは動画要約アシスタントです。この YouTube 動画の内容を視聴して理解し、日本語で簡潔かつ具体的に要約してください。";

// キャッシュキー: video-id + model + prompt-version + language + 入力経路（+ 詳細フラグ）
function cacheKeyFor(videoId, cfg, detail, sourceMode) {
    return `cache:${videoId}|${cfg.geminiModel}|${cfg.promptVersion}|${cfg.language}|${sourceMode}|${detail ? "d" : "s"}`;
}

// JSON 出力スキーマを指示するプロンプトを組み立てる。
function buildPrompt(cfg, detail, sourceMode) {
    const instruction = (cfg.customPrompt && cfg.customPrompt.trim()) || DEFAULT_INSTRUCTION;
    const depth = detail
        ? "重要ポイントは 6〜10 個、視聴すべき箇所は 4 個以上を目安に、詳しく述べてください。"
        : "重要ポイントは 3〜5 個、視聴すべき箇所は可能な範囲で示してください。";
    const sourceInstruction = sourceMode === "youtube-caption"
        ? "以下に渡す字幕テキストを主な根拠として要約してください。字幕は [mm:ss] 形式の時刻を含みます。"
        : "YouTube URL の動画入力を主な根拠として要約してください。";
    return [
        instruction,
        sourceInstruction,
        depth,
        "出力は次の JSON 構造だけを返してください（前後に説明文やコードフェンスを付けない）。",
        '{ "summary": "動画全体の短い概要", "key_points": ["重要点1", "重要点2"], ' +
            '"watch_sections": [{"timestamp": "12:34", "reason": "視聴する価値のある理由"}], ' +
            `"source_mode": "${sourceMode}" }`,
        "タイムスタンプが特定できない場合は watch_sections を空配列にしてください。",
    ].join("\n");
}

async function loadConfig() {
    const stored = await browser.storage.local.get(Object.keys(DEFAULTS));
    return { ...DEFAULTS, ...stored };
}

function sanitizeLogDetails(value, depth = 0) {
    if (value == null || typeof value === "boolean" || typeof value === "number") return value;
    if (typeof value === "string") return value.length > 300 ? `${value.slice(0, 300)}...` : value;
    if (depth > 3) return "[max-depth]";
    if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeLogDetails(item, depth + 1));
    if (typeof value === "object") {
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            if (/api[-_]?key|token|secret|password|transcript|text|raw/i.test(key)) {
                out[key] = "[redacted]";
            } else {
                out[key] = sanitizeLogDetails(item, depth + 1);
            }
        }
        return out;
    }
    return String(value);
}

async function appendLog(entry) {
    const clean = {
        ts: formatLocalTimestamp(new Date()),
        build: BACKGROUND_BUILD,
        source: entry && entry.source ? String(entry.source) : "background",
        event: entry && entry.event ? String(entry.event) : "unknown",
        videoId: entry && entry.videoId ? String(entry.videoId) : "",
        url: entry && entry.url ? String(entry.url).slice(0, 300) : "",
        details: sanitizeLogDetails(entry && entry.details ? entry.details : {}),
    };
    try {
        const got = await browser.storage.local.get(LOG_KEY);
        const logs = Array.isArray(got[LOG_KEY]) ? got[LOG_KEY] : [];
        logs.push(clean);
        await browser.storage.local.set({ [LOG_KEY]: logs.slice(-MAX_LOGS) });
    } catch (_) {
        // Logging must never break user-visible behavior.
    }
    mirrorLogToNative(clean);
    return clean;
}

async function storeLocalLog(entry) {
    try {
        const got = await browser.storage.local.get(LOG_KEY);
        const logs = Array.isArray(got[LOG_KEY]) ? got[LOG_KEY] : [];
        logs.push(entry);
        await browser.storage.local.set({ [LOG_KEY]: logs.slice(-MAX_LOGS) });
    } catch (_) {}
}

function formatLocalTimestamp(date) {
    const pad = (value, size = 2) => String(value).padStart(size, "0");
    const offsetMinutes = -date.getTimezoneOffset();
    const offsetSign = offsetMinutes >= 0 ? "+" : "-";
    const absOffset = Math.abs(offsetMinutes);
    return [
        `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`,
        `GMT${offsetSign}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`,
    ].join(" ");
}

async function getLogs(limit = MAX_LOGS) {
    const got = await browser.storage.local.get(LOG_KEY);
    const logs = Array.isArray(got[LOG_KEY]) ? got[LOG_KEY] : [];
    return { ok: true, logs: logs.slice(-Math.max(1, Math.min(MAX_LOGS, Number(limit) || MAX_LOGS))), backgroundBuild: BACKGROUND_BUILD };
}

async function clearLogs() {
    logGeneration += 1;
    clearLogMirrorQueue();
    await browser.storage.local.remove(LOG_KEY);
    try {
        await browser.runtime.sendNativeMessage({ type: "clearLogFile", generation: logGeneration });
    } catch (_) {}
    return { ok: true, backgroundBuild: BACKGROUND_BUILD };
}

function clearLogMirrorQueue() {
    if (logMirrorTimer) {
        clearTimeout(logMirrorTimer);
        logMirrorTimer = 0;
    }
    logMirrorQueue = [];
    logMirrorFailureLogged = false;
    logMirrorSuccessLogged = false;
}

function mirrorLogToNative(entry) {
    logMirrorQueue.push({ generation: logGeneration, entry });
    if (logMirrorQueue.length >= LOG_MIRROR_BATCH_SIZE) {
        flushLogMirrorQueue();
        return;
    }
    if (logMirrorTimer) return;
    logMirrorTimer = setTimeout(flushLogMirrorQueue, LOG_MIRROR_DELAY_MS);
}

function flushLogMirrorQueue() {
    if (logMirrorTimer) {
        clearTimeout(logMirrorTimer);
        logMirrorTimer = 0;
    }
    const batch = logMirrorQueue.splice(0, LOG_MIRROR_BATCH_SIZE);
    if (!batch.length) return;
    const generation = batch[0].generation;
    const entries = batch
        .filter((item) => item.generation === generation)
        .map((item) => item.entry);
    if (!entries.length || generation !== logGeneration) return;
    try {
        browser.runtime.sendNativeMessage({ type: "appendLogs", entries, generation }).then((response) => {
            if (generation !== logGeneration) return;
            if (response && response.ok) {
                recordLogMirrorSuccess(response);
                return;
            }
            recordLogMirrorFailure(response && response.error ? response.error : "native appendLogs failed", response);
        }).catch((err) => {
            if (generation !== logGeneration) return;
            recordLogMirrorFailure(String(err), {});
        });
    } catch (err) {
        if (generation !== logGeneration) return;
        recordLogMirrorFailure(String(err), {});
    }
    if (logMirrorQueue.length) {
        logMirrorTimer = setTimeout(flushLogMirrorQueue, LOG_MIRROR_DELAY_MS);
    }
}

function recordLogMirrorSuccess(response) {
    if (logMirrorSuccessLogged) return;
    logMirrorSuccessLogged = true;
    storeLocalLog({
        ts: formatLocalTimestamp(new Date()),
        build: BACKGROUND_BUILD,
        source: "background",
        event: "log-mirror-ok",
        videoId: "",
        url: "",
        details: sanitizeLogDetails({
            logPath: response && response.logPath,
            count: response && response.count,
        }),
    });
}

function recordLogMirrorFailure(error, response) {
    if (logMirrorFailureLogged) return;
    logMirrorFailureLogged = true;
    storeLocalLog({
        ts: formatLocalTimestamp(new Date()),
        build: BACKGROUND_BUILD,
        source: "background",
        event: "log-mirror-failed",
        videoId: "",
        url: "",
        details: sanitizeLogDetails({ error, response }),
    });
}

async function readCache(key, ttlHours) {
    const got = await browser.storage.local.get(key);
    const entry = got[key];
    if (!entry) return null;
    const ageMs = Date.now() - entry.ts;
    if (ageMs > ttlHours * 3600 * 1000) {
        await browser.storage.local.remove(key);
        return null;
    }
    return entry.text;
}

async function writeCache(key, text) {
    await browser.storage.local.set({ [key]: { text, ts: Date.now() } });
}

// 同一動画への同時リクエストを 1 件へまとめる。
const inFlight = new Map();
const jobs = new Map();
let lastJobSnapshot = null;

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

function decodeEntities(text) {
    return String(text || "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, "\"")
        .replace(/&#39;/g, "'");
}

function formatMs(ms) {
    const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function selectCaptionTrack(tracks, language) {
    if (!Array.isArray(tracks) || !tracks.length) return null;
    const desired = String(language || "ja").toLowerCase();
    const score = (track) => {
        const lang = String(track.languageCode || "").toLowerCase();
        const name = track.name && Array.isArray(track.name.runs)
            ? track.name.runs.map((run) => run.text || "").join("")
            : "";
        let value = 0;
        if (lang === desired) value += 100;
        if (lang.startsWith(desired.split("-")[0])) value += 60;
        if (lang === "ja") value += 45;
        if (lang === "en") value += 25;
        if (track.kind !== "asr") value += 10;
        if (/日本語|Japanese/i.test(name)) value += 8;
        return value;
    };
    return [...tracks].sort((a, b) => score(b) - score(a))[0];
}

function captionUrlWithJsonFormat(baseUrl) {
    const url = new URL(baseUrl);
    url.searchParams.set("fmt", "json3");
    return url.toString();
}

function parseJson3Transcript(text) {
    const data = JSON.parse(text);
    const lines = [];
    for (const event of data.events || []) {
        const parts = (event.segs || [])
            .map((seg) => seg.utf8 || "")
            .join("")
            .replace(/\s+/g, " ")
            .trim();
        if (!parts) continue;
        lines.push(`[${formatMs(event.tStartMs)}] ${parts}`);
    }
    return lines.join("\n");
}

function parseXmlTranscript(text) {
    const lines = [];
    const pattern = /<text\b[^>]*start="([^"]+)"[^>]*>([\s\S]*?)<\/text>/g;
    for (const match of text.matchAll(pattern)) {
        const seconds = Number(match[1]);
        const body = decodeEntities(match[2]).replace(/\s+/g, " ").trim();
        if (body) lines.push(`[${formatMs(seconds * 1000)}] ${body}`);
    }
    return lines.join("\n");
}

async function fetchCaptionTranscript(videoId, url, language) {
    const watchUrl = url || `https://www.youtube.com/watch?v=${videoId}`;
    try {
        const pageResponse = await fetch(watchUrl, { credentials: "include" });
        if (!pageResponse.ok) {
            return { ok: false, attempted: true, reason: `watch-page-http-${pageResponse.status}` };
        }
        const html = await pageResponse.text();
        const jsonText = balancedJsonAfter(html, "ytInitialPlayerResponse");
        if (!jsonText) return { ok: false, attempted: true, reason: "player-response-not-found" };

        const player = JSON.parse(jsonText);
        const tracks = player.captions &&
            player.captions.playerCaptionsTracklistRenderer &&
            player.captions.playerCaptionsTracklistRenderer.captionTracks;
        if (!Array.isArray(tracks) || !tracks.length) {
            return { ok: false, attempted: true, reason: "caption-tracks-not-found" };
        }

        const track = selectCaptionTrack(tracks, language);
        if (!track || !track.baseUrl) {
            return { ok: false, attempted: true, reason: "caption-track-without-url" };
        }

        const captionResponse = await fetch(captionUrlWithJsonFormat(track.baseUrl), { credentials: "include" });
        if (!captionResponse.ok) {
            return { ok: false, attempted: true, reason: `caption-http-${captionResponse.status}` };
        }
        const captionText = await captionResponse.text();
        let transcript = "";
        try {
            transcript = parseJson3Transcript(captionText);
        } catch (_) {
            transcript = parseXmlTranscript(captionText);
        }
        transcript = transcript.trim();
        if (!transcript) {
            return { ok: false, attempted: true, reason: "caption-empty" };
        }

        return {
            ok: true,
            attempted: true,
            transcript,
            languageCode: track.languageCode || "",
            isAutoGenerated: track.kind === "asr",
            lineCount: transcript.split("\n").filter(Boolean).length,
        };
    } catch (err) {
        return { ok: false, attempted: true, reason: String(err) };
    }
}

async function summarize(request) {
    const cfg = await loadConfig();
    const detail = !!request.detail;
    await appendLog({ source: "background", event: "summarize-start", videoId: request.videoId, url: request.url, details: { detail, refresh: !!request.refresh } });
    const captions = await fetchCaptionTranscript(request.videoId, request.url, cfg.language);
    const sourceMode = "youtube-caption";
    await appendLog({
        source: "background",
        event: captions.ok ? "caption-fetch-ok" : "caption-fetch-failed",
        videoId: request.videoId,
        url: request.url,
        details: captions.ok
            ? { languageCode: captions.languageCode, isAutoGenerated: captions.isAutoGenerated, lineCount: captions.lineCount }
            : { reason: captions.reason, attempted: captions.attempted },
    });
    if (!captions.ok) {
        return {
            ok: false,
            errorKind: "caption-unavailable",
            error: "この動画では字幕を取得できませんでした。字幕がある動画で再試行してください。",
            sourceMode,
            captionStatus: captions,
            backgroundBuild: BACKGROUND_BUILD,
        };
    }
    const key = cacheKeyFor(request.videoId, cfg, detail, sourceMode);

    // キャッシュ（再生成・詳細要求時はバイパス）。
    if (cfg.cacheEnabled && !request.refresh) {
        const cached = await readCache(key, cfg.cacheTtlHours);
        if (cached != null) {
            await appendLog({ source: "background", event: "cache-hit", videoId: request.videoId, url: request.url, details: { sourceMode, detail } });
            return { ok: true, text: cached, cached: true, sourceMode, captionStatus: captions };
        }
    }

    if (inFlight.has(key)) {
        await appendLog({ source: "background", event: "inflight-join", videoId: request.videoId, url: request.url, details: { sourceMode, detail } });
        return inFlight.get(key);
    }

    const task = (async () => {
        const nativeMessage = {
            type: "summarize",
            url: request.url,
            model: cfg.geminiModel,
            prompt: buildPrompt(cfg, detail, sourceMode),
            language: cfg.language,
            transcript: captions.transcript,
            sourceMode,
        };

        let response;
        try {
            await appendLog({ source: "background", event: "native-request", videoId: request.videoId, url: request.url, details: { model: cfg.geminiModel, sourceMode, transcriptLineCount: captions.lineCount } });
            response = await browser.runtime.sendNativeMessage(nativeMessage);
        } catch (err) {
            await appendLog({ source: "background", event: "native-error", videoId: request.videoId, url: request.url, details: { error: String(err) } });
            return { ok: false, errorKind: "native", error: String(err) };
        }

        await appendLog({ source: "background", event: "native-response", videoId: request.videoId, url: request.url, details: { ok: !!(response && response.ok), errorKind: response && response.errorKind, httpStatus: response && response.httpStatus, nativeBuild: response && response.nativeBuild } });

        if (!response || typeof response !== "object") {
            return { ok: false, errorKind: "native", error: "native returned no object response", backgroundBuild: BACKGROUND_BUILD };
        }
        response.backgroundBuild = BACKGROUND_BUILD;
        response.sourceMode = sourceMode;
        response.captionStatus = captions.ok
            ? {
                ok: true,
                attempted: true,
                languageCode: captions.languageCode,
                isAutoGenerated: captions.isAutoGenerated,
                lineCount: captions.lineCount,
            }
            : captions;
        if (response.ok && typeof response.text === "string") {
            if (cfg.cacheEnabled) {
                await writeCache(key, response.text);
            }
        }
        return response;
    })();

    inFlight.set(key, task);
    try {
        return await task;
    } finally {
        inFlight.delete(key);
    }
}

async function clearCache() {
    const all = await browser.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith("cache:"));
    if (keys.length) await browser.storage.local.remove(keys);
    await appendLog({ source: "background", event: "cache-cleared", details: { cleared: keys.length } });
    return { ok: true, cleared: keys.length, backgroundBuild: BACKGROUND_BUILD };
}

async function debugStatus() {
    const native = await browser.runtime.sendNativeMessage({ type: "getStatus" });
    const cfg = await loadConfig();
    const all = await browser.storage.local.get(null);
    const cacheKeys = Object.keys(all).filter((key) => key.startsWith("cache:"));
    const now = Date.now();
    const jobList = Array.from(jobs.entries()).map(([jobId, job]) => ({
        jobId,
        status: job.status,
        ageSeconds: Math.round((now - (job.startedAt || now)) / 1000),
        errorKind: job.result && job.result.errorKind ? job.result.errorKind : "",
    }));

    return {
        ok: true,
        backgroundBuild: BACKGROUND_BUILD,
        native,
        config: {
            geminiModel: cfg.geminiModel,
            cacheEnabled: !!cfg.cacheEnabled,
            cacheTtlHours: cfg.cacheTtlHours,
            hasCustomPrompt: !!(cfg.customPrompt && cfg.customPrompt.trim()),
        },
        route: {
            active: lastJobSnapshot && lastJobSnapshot.route ? lastJobSnapshot.route : "caption-only",
            captionAttempted: lastJobSnapshot ? !!lastJobSnapshot.captionAttempted : false,
            captionPathImplemented: true,
            note: "字幕が取得できる動画だけ youtube-caption で要約します。YouTube URL 動画入力へのフォールバックは無効化しています。",
        },
        cache: { count: cacheKeys.length },
        inFlightCount: inFlight.size,
        jobs: jobList,
        lastJob: lastJobSnapshot,
    };
}

function startSummaryJob(request) {
    const jobId = `summary:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const startedAt = Date.now();
    appendLog({ source: "background", event: "job-created", videoId: request.videoId, url: request.url, details: { jobId, detail: !!request.detail, refresh: !!request.refresh } });
    jobs.set(jobId, { status: "pending", startedAt });
    lastJobSnapshot = {
        jobId,
        status: "pending",
        startedAt,
        videoId: request.videoId || "",
        url: request.url || "",
        detail: !!request.detail,
        refresh: !!request.refresh,
        route: "caption-first",
        captionAttempted: false,
        captionPathImplemented: true,
    };

    summarize(request)
        .then((result) => {
            const finalResult = result || { ok: false, errorKind: "unknown", error: "empty job result" };
            lastJobSnapshot = {
                ...lastJobSnapshot,
                jobId,
                status: "done",
                completedAt: Date.now(),
                ok: !!finalResult.ok,
                errorKind: finalResult.errorKind || "",
                error: finalResult.error || "",
                httpStatus: finalResult.httpStatus || null,
                retryAfter: finalResult.retryAfter || null,
                cached: !!finalResult.cached,
                route: finalResult.sourceMode || "youtube-url",
                captionAttempted: !!(finalResult.captionStatus && finalResult.captionStatus.attempted),
                captionStatus: finalResult.captionStatus || null,
                nativeBuild: finalResult.nativeBuild || "",
                backgroundBuild: finalResult.backgroundBuild || BACKGROUND_BUILD,
            };
            appendLog({ source: "background", event: "job-done", videoId: request.videoId, url: request.url, details: { jobId, ok: !!finalResult.ok, errorKind: finalResult.errorKind || "", cached: !!finalResult.cached, sourceMode: finalResult.sourceMode || "" } });
            jobs.set(jobId, { status: "done", startedAt, result: finalResult });
        })
        .catch((err) => {
            const finalResult = { ok: false, errorKind: "unknown", error: String(err), backgroundBuild: BACKGROUND_BUILD };
            lastJobSnapshot = {
                ...lastJobSnapshot,
                jobId,
                status: "done",
                completedAt: Date.now(),
                ok: false,
                errorKind: finalResult.errorKind,
                error: finalResult.error,
                backgroundBuild: BACKGROUND_BUILD,
            };
            appendLog({ source: "background", event: "job-exception", videoId: request.videoId, url: request.url, details: { jobId, error: finalResult.error } });
            jobs.set(jobId, { status: "done", startedAt, result: finalResult });
        });

    return Promise.resolve({ ok: false, errorKind: "pending", jobId, backgroundBuild: BACKGROUND_BUILD });
}

function getSummaryJob(jobId) {
    const job = jobs.get(jobId);
    if (!job) {
        return Promise.resolve({ ok: false, errorKind: "unknown", error: "summary job not found", backgroundBuild: BACKGROUND_BUILD });
    }
    if (job.status === "pending") {
        return Promise.resolve({ ok: false, errorKind: "pending", jobId, backgroundBuild: BACKGROUND_BUILD });
    }
    jobs.delete(jobId);
    return Promise.resolve(job.result);
}

browser.runtime.onMessage.addListener((request) => {
    switch (request && request.type) {
        case "summarize":
            return startSummaryJob(request);
        case "getSummaryJob":
            return getSummaryJob(request.jobId);
        case "clearCache":
            return clearCache();
        case "debugStatus":
            return debugStatus();
        case "addLog":
            return appendLog(request.entry || {}).then((entry) => ({ ok: true, entry, backgroundBuild: BACKGROUND_BUILD }));
        case "getLogs":
            return getLogs(request.limit);
        case "clearLogs":
            return clearLogs();
        default:
            return Promise.resolve({ ok: false, errorKind: "unknown", error: "unknown message type" });
    }
});
