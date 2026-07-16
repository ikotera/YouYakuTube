// YouYakuTube background service worker
// 責務: 要約リクエストの受付・重複排除・キャッシュ・ネイティブ通信。
// API キーは扱わない（ネイティブハンドラが Keychain から読む）。

"use strict";

const BACKGROUND_BUILD = "bg-20260716-gemini-31-lite-v3";
const CACHE_SCHEMA_VERSION = "caption-v2";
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
    geminiModel: "gemini-3.1-flash-lite",
    promptVersion: "v1",
    language: "ja",
    cacheEnabled: true,
    cacheTtlHours: 24,
    customPrompt: "",
};

const DEFAULT_INSTRUCTION =
    "あなたは動画要約アシスタントです。この YouTube 動画の内容を視聴して理解し、日本語で簡潔かつ具体的に要約してください。";
const INNERTUBE_FALLBACK_CONTEXTS = [
    { client: { clientName: "WEB", clientVersion: "2.20260714.01.00" } },
    { client: { clientName: "ANDROID", clientVersion: "20.10.38" } },
    { client: { clientName: "IOS", clientVersion: "20.10.4" } },
];
const BENCHMARK_DEFINITIONS = {
    "interactions-url": {
        label: "Interactions API + YouTube URL + 要約作成",
        apiMode: "interactions",
        sourceMode: "youtube-url",
        needsCaption: false,
    },
    "interactions-caption": {
        label: "Interactions API + 字幕取得 + 要約作成",
        apiMode: "interactions",
        sourceMode: "youtube-caption",
        needsCaption: true,
    },
    "generate-caption": {
        label: "generateContent + 字幕取得 + 要約作成",
        apiMode: "generateContent",
        sourceMode: "youtube-caption",
        needsCaption: true,
    },
};

function transcriptFingerprint(text) {
    const value = String(text || "");
    let h1 = 0xdeadbeef ^ value.length;
    let h2 = 0x41c6ce57 ^ value.length;
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 2654435761);
        h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `${value.length}-${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}`;
}

// 字幕内容と抽出スキーマを含め、部分取得や旧抽出結果のキャッシュを再利用しない。
function cacheKeyFor(videoId, cfg, detail, sourceMode, captionFingerprint) {
    return `cache:${CACHE_SCHEMA_VERSION}|${videoId}|${cfg.geminiModel}|${cfg.promptVersion}|${cfg.language}|${sourceMode}|${detail ? "d" : "s"}|${captionFingerprint}`;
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
    const cfg = { ...DEFAULTS, ...stored };
    // 旧既定値を保存済みの環境も、今回選定した安定版へ自動移行する。
    if (cfg.geminiModel === "gemini-3.5-flash") {
        cfg.geminiModel = DEFAULTS.geminiModel;
        await browser.storage.local.set({ geminiModel: cfg.geminiModel });
    }
    return cfg;
}

function sanitizeLogDetails(value, depth = 0) {
    if (value == null || typeof value === "boolean" || typeof value === "number") return value;
    if (typeof value === "string") return value.length > 300 ? `${value.slice(0, 300)}...` : value;
    if (depth > 5) return "[max-depth]";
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

function timedTask(name, startedMs, details = {}) {
    const completedMs = Date.now();
    return {
        name,
        startedAt: formatLocalTimestamp(new Date(startedMs)),
        completedAt: formatLocalTimestamp(new Date(completedMs)),
        durationMs: completedMs - startedMs,
        ...details,
    };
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
    const sorted = sortedCaptionTracks(tracks, language);
    return sorted[0] || null;
}

function sortedCaptionTracks(tracks, language) {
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
    return [...tracks].sort((a, b) => score(b) - score(a));
}

function captionTrackDiagnostics(tracks) {
    if (!Array.isArray(tracks)) return [];
    return tracks.slice(0, 12).map((track) => {
        const name = track.name && Array.isArray(track.name.runs)
            ? track.name.runs.map((run) => run.text || "").join("")
            : (track.name && track.name.simpleText ? track.name.simpleText : "");
        return {
            languageCode: track.languageCode || "",
            kind: track.kind || "",
            name,
            hasBaseUrl: !!track.baseUrl,
            isTranslatable: !!track.isTranslatable,
            baseUrl: captionUrlDiagnostics(track.baseUrl),
        };
    });
}

function captionUrlDiagnostics(rawUrl) {
    if (!rawUrl) return null;
    try {
        const url = new URL(rawUrl);
        const safeParams = {};
        const allowedValueKeys = new Set([
            "v", "lang", "tlang", "fmt", "name", "kind", "c", "cver",
            "xoaf", "xorb", "xobt", "xovt",
        ]);
        for (const [key, value] of url.searchParams.entries()) {
            if (allowedValueKeys.has(key)) {
                safeParams[key] = value;
            }
        }
        return {
            origin: url.origin,
            pathname: url.pathname,
            paramKeys: Array.from(new Set(Array.from(url.searchParams.keys()))).sort(),
            params: safeParams,
            hasSignature: url.searchParams.has("sig") || url.searchParams.has("signature"),
            hasPot: url.searchParams.has("pot"),
            length: rawUrl.length,
        };
    } catch (err) {
        return { error: String(err), length: String(rawUrl).length };
    }
}

function captionUrlWithJsonFormat(baseUrl) {
    return captionUrlWithFormat(baseUrl, "json3");
}

function captionUrlWithFormat(baseUrl, format) {
    const url = new URL(baseUrl);
    url.searchParams.set("fmt", format);
    return url.toString();
}

function captionUrlWithOptions(baseUrl, { format, targetLanguage } = {}) {
    const url = new URL(baseUrl);
    if (format && format !== "original") {
        url.searchParams.set("fmt", format);
    }
    if (targetLanguage) {
        url.searchParams.set("tlang", targetLanguage);
    }
    return url.toString();
}

function minimalCaptionUrl(videoId, track, { format, targetLanguage } = {}) {
    const url = new URL("https://www.youtube.com/api/timedtext");
    url.searchParams.set("v", videoId);
    if (track.languageCode) {
        url.searchParams.set("lang", track.languageCode);
    }
    if (track.kind) {
        url.searchParams.set("kind", track.kind);
    }
    if (format && format !== "original") {
        url.searchParams.set("fmt", format);
    }
    if (targetLanguage) {
        url.searchParams.set("tlang", targetLanguage);
    }
    url.searchParams.set("hl", "ja");
    return url.toString();
}

function extractInnertubeApiKey(html) {
    const match = String(html || "").match(/"INNERTUBE_API_KEY"\s*:\s*"([a-zA-Z0-9_-]+)"/);
    return match ? match[1] : "";
}

function extractInnertubeContext(html) {
    const jsonText = balancedJsonAfter(String(html || ""), "\"INNERTUBE_CONTEXT\"");
    if (!jsonText) return null;
    try {
        const context = JSON.parse(jsonText);
        return context && context.client ? context : null;
    } catch (_) {
        return null;
    }
}

function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
}

function innertubeContextCandidates(watchHtml) {
    const candidates = [];
    const seen = new Set();
    const add = (context, source) => {
        if (!context || !context.client || !context.client.clientName || !context.client.clientVersion) return;
        const candidate = cloneJson(context);
        const key = `${candidate.client.clientName}:${candidate.client.clientVersion}:${candidate.client.visitorData || ""}`;
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({ source, context: candidate });
    };

    add(extractInnertubeContext(watchHtml), "watch-context");
    for (const context of INNERTUBE_FALLBACK_CONTEXTS) {
        add(context, "fallback-context");
    }
    return candidates;
}

function captionsJsonFromPlayerResponse(player) {
    return player &&
        player.captions &&
        player.captions.playerCaptionsTracklistRenderer
        ? player.captions.playerCaptionsTracklistRenderer
        : null;
}

async function fetchInnertubeCaptionTracks(videoId, watchHtml) {
    const apiKey = extractInnertubeApiKey(watchHtml);
    if (!apiKey) {
        return { ok: false, attempted: false, reason: "innertube-api-key-not-found" };
    }

    const attempts = [];
    for (const candidate of innertubeContextCandidates(watchHtml)) {
        const context = candidate.context;
        const client = context.client || {};
        const headers = {
            "content-type": "application/json",
            "accept-language": "en-US,en;q=0.9",
            "x-youtube-client-name": String(client.clientName || ""),
            "x-youtube-client-version": String(client.clientVersion || ""),
        };
        if (client.visitorData) {
            headers["x-goog-visitor-id"] = client.visitorData;
        }

        try {
        const response = await fetch(`https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(apiKey)}`, {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify({
                context,
                videoId,
                contentCheckOk: true,
                racyCheckOk: true,
            }),
        });
        if (!response.ok) {
            attempts.push({
                source: candidate.source,
                clientName: client.clientName || "",
                clientVersion: client.clientVersion || "",
                hasVisitorData: !!client.visitorData,
                reason: `innertube-http-${response.status}`,
                httpStatus: response.status,
            });
            continue;
        }

        const player = await response.json();
        const playabilityStatus = player.playabilityStatus || {};
        if (playabilityStatus.status && playabilityStatus.status !== "OK") {
            attempts.push({
                source: candidate.source,
                clientName: client.clientName || "",
                clientVersion: client.clientVersion || "",
                hasVisitorData: !!client.visitorData,
                reason: `innertube-playability-${playabilityStatus.status}`,
                playabilityReason: playabilityStatus.reason || "",
            });
            continue;
        }

        const captionsJson = captionsJsonFromPlayerResponse(player);
        const tracks = captionsJson && Array.isArray(captionsJson.captionTracks)
            ? captionsJson.captionTracks
            : [];
        attempts.push({
            source: candidate.source,
            clientName: client.clientName || "",
            clientVersion: client.clientVersion || "",
            hasVisitorData: !!client.visitorData,
            ok: tracks.length > 0,
            reason: tracks.length ? "" : "innertube-caption-tracks-not-found",
            trackCount: tracks.length,
            playabilityStatus: playabilityStatus.status || "",
        });
        if (!tracks.length) {
            continue;
        }
        return {
            ok: true,
            attempted: true,
            reason: "",
            tracks,
            trackCount: tracks.length,
            attempts,
            translationLanguageCount: captionsJson && Array.isArray(captionsJson.translationLanguages)
                ? captionsJson.translationLanguages.length
                : 0,
            trackDiagnostics: captionTrackDiagnostics(tracks),
            playabilityStatus: playabilityStatus.status || "",
            clientName: client.clientName || "",
            clientVersion: client.clientVersion || "",
            contextSource: candidate.source,
        };
        } catch (err) {
            attempts.push({
                source: candidate.source,
                clientName: client.clientName || "",
                clientVersion: client.clientVersion || "",
                hasVisitorData: !!client.visitorData,
                reason: `innertube-error:${String(err)}`,
            });
        }
    }

    return {
        ok: false,
        attempted: true,
        reason: attempts.length ? attempts[attempts.length - 1].reason : "innertube-no-context-candidates",
        attempts,
        httpStatus: attempts.find((attempt) => attempt.httpStatus)?.httpStatus || null,
    };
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

function parseSrv3Transcript(text) {
    const lines = [];
    const pattern = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
    for (const match of text.matchAll(pattern)) {
        const attrs = match[1] || "";
        const startMatch = attrs.match(/\bt="([^"]+)"/);
        const startMs = startMatch ? Number(startMatch[1]) : 0;
        const body = decodeEntities(match[2])
            .replace(/<[^>]+>/g, "")
            .replace(/\s+/g, " ")
            .trim();
        if (body) lines.push(`[${formatMs(startMs)}] ${body}`);
    }
    return lines.join("\n");
}

function parseVttTranscript(text) {
    const lines = [];
    const blocks = String(text || "").split(/\n\s*\n/);
    for (const block of blocks) {
        const rows = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        const timeLineIndex = rows.findIndex((line) => line.includes("-->"));
        if (timeLineIndex < 0) continue;
        const timeLine = rows[timeLineIndex];
        const start = timeLine.split("-->")[0].trim().replace(",", ".");
        const parts = rows.slice(timeLineIndex + 1)
            .filter((line) => !/^(align|position|line|size):/i.test(line))
            .join(" ")
            .replace(/<[^>]+>/g, "")
            .replace(/\s+/g, " ")
            .trim();
        if (parts) lines.push(`[${start.replace(/^\d+:/, "")}] ${decodeEntities(parts)}`);
    }
    return lines.join("\n");
}

function parseCaptionText(text) {
    const attempts = [];
    const tryParser = (name, parser) => {
        try {
            const transcript = parser(text).trim();
            const lineCount = transcript ? transcript.split("\n").filter(Boolean).length : 0;
            attempts.push({ parser: name, ok: lineCount > 0, lineCount });
            if (lineCount > 0) return transcript;
        } catch (err) {
            attempts.push({ parser: name, ok: false, error: String(err).slice(0, 120) });
        }
        return "";
    };

    const parsers = [
        ["json3", parseJson3Transcript],
        ["legacy-xml", parseXmlTranscript],
        ["srv3", parseSrv3Transcript],
        ["vtt", parseVttTranscript],
    ];
    for (const [name, parser] of parsers) {
        const transcript = tryParser(name, parser);
        if (transcript) return { transcript, parser: name, attempts };
    }
    return { transcript: "", parser: "", attempts };
}

async function fetchTranscriptFromTracks(tracks, language, options = {}) {
    if (!Array.isArray(tracks) || !tracks.length) {
        return { ok: false, attempted: true, reason: "caption-tracks-not-found", trackCount: 0, tracks: [] };
    }
    const sortedTracks = sortedCaptionTracks(tracks, language) || [];
    const tracksWithUrls = sortedTracks.filter((track) => track && track.baseUrl);
    if (!tracksWithUrls.length) {
        return {
            ok: false,
            attempted: true,
            reason: "caption-track-without-url",
            trackCount: tracks.length,
            tracks: captionTrackDiagnostics(tracks),
        };
    }

    const captionAttempts = [];
    const desiredLanguage = String(language || "ja").toLowerCase();
    for (const track of tracksWithUrls) {
        const targetLanguage = track.isTranslatable && String(track.languageCode || "").toLowerCase() !== desiredLanguage
            ? desiredLanguage
            : "";
        const urls = [
            { format: "json3", variant: "direct", url: captionUrlWithJsonFormat(track.baseUrl) },
            { format: "original", variant: "direct", url: track.baseUrl },
            { format: "srv3", variant: "direct", url: captionUrlWithFormat(track.baseUrl, "srv3") },
            { format: "vtt", variant: "direct", url: captionUrlWithFormat(track.baseUrl, "vtt") },
        ];
        if (targetLanguage) {
            urls.push(
                { format: "json3", variant: `tlang:${targetLanguage}`, url: captionUrlWithOptions(track.baseUrl, { format: "json3", targetLanguage }) },
                { format: "srv3", variant: `tlang:${targetLanguage}`, url: captionUrlWithOptions(track.baseUrl, { format: "srv3", targetLanguage }) },
                { format: "vtt", variant: `tlang:${targetLanguage}`, url: captionUrlWithOptions(track.baseUrl, { format: "vtt", targetLanguage }) },
            );
        }
        if (options.videoId) {
            urls.push(
                { format: "json3", variant: "minimal", url: minimalCaptionUrl(options.videoId, track, { format: "json3" }) },
                { format: "original", variant: "minimal", url: minimalCaptionUrl(options.videoId, track, { format: "original" }) },
                { format: "srv3", variant: "minimal", url: minimalCaptionUrl(options.videoId, track, { format: "srv3" }) },
                { format: "vtt", variant: "minimal", url: minimalCaptionUrl(options.videoId, track, { format: "vtt" }) },
            );
            if (targetLanguage) {
                urls.push(
                    { format: "json3", variant: `minimal:tlang:${targetLanguage}`, url: minimalCaptionUrl(options.videoId, track, { format: "json3", targetLanguage }) },
                    { format: "srv3", variant: `minimal:tlang:${targetLanguage}`, url: minimalCaptionUrl(options.videoId, track, { format: "srv3", targetLanguage }) },
                    { format: "vtt", variant: `minimal:tlang:${targetLanguage}`, url: minimalCaptionUrl(options.videoId, track, { format: "vtt", targetLanguage }) },
                );
            }
        }
        for (const item of urls) {
            try {
                const captionResponse = await fetch(item.url, { credentials: "include" });
                const contentType = captionResponse.headers.get("content-type") || "";
                if (!captionResponse.ok) {
                    captionAttempts.push({
                        format: item.format,
                        variant: item.variant,
                        httpStatus: captionResponse.status,
                        contentType,
                        requestUrl: captionUrlDiagnostics(item.url),
                        languageCode: track.languageCode || "",
                        kind: track.kind || "",
                        selectedTrack: captionTrackDiagnostics([track])[0],
                    });
                    continue;
                }
                const captionText = await captionResponse.text();
                const parsed = parseCaptionText(captionText);
                captionAttempts.push({
                    format: item.format,
                    variant: item.variant,
                    httpStatus: captionResponse.status,
                    contentType,
                    responseLength: captionText.length,
                    parser: parsed.parser,
                    parserAttempts: parsed.attempts,
                    requestUrl: captionUrlDiagnostics(item.url),
                    languageCode: track.languageCode || "",
                    kind: track.kind || "",
                    selectedTrack: captionTrackDiagnostics([track])[0],
                });
                if (parsed.transcript) {
                    return {
                        ok: true,
                        attempted: true,
                        transcript: parsed.transcript,
                        languageCode: track.languageCode || "",
                        isAutoGenerated: track.kind === "asr",
                        lineCount: parsed.transcript.split("\n").filter(Boolean).length,
                        trackCount: tracks.length,
                        selectedTrack: captionTrackDiagnostics([track])[0],
                        captionFormat: item.format,
                        captionVariant: item.variant,
                        captionParser: parsed.parser,
                        captionAttempts,
                    };
                }
            } catch (err) {
                captionAttempts.push({
                    format: item.format,
                    variant: item.variant,
                    error: String(err).slice(0, 160),
                    requestUrl: captionUrlDiagnostics(item.url),
                    languageCode: track.languageCode || "",
                    kind: track.kind || "",
                    selectedTrack: captionTrackDiagnostics([track])[0],
                });
            }
        }
    }

    const tabText = await fetchCaptionTextFromTab(options.tabId, tracksWithUrls, language, options.videoId || "");
    await appendLog({
        source: "background",
        event: tabText.ok ? "caption-content-page-text-ok" : "caption-content-page-text-failed",
        videoId: options.videoId || "",
        url: options.url || "",
        details: {
            reason: tabText.reason || "",
            format: tabText.format || "",
            contentType: tabText.contentType || "",
            responseLength: tabText.text ? tabText.text.length : 0,
            attemptCount: Array.isArray(tabText.attempts) ? tabText.attempts.length : 0,
            attempts: tabText.attempts || [],
            contentBuild: tabText.contentBuild || "",
            transport: tabText.transport || "",
            directFailure: tabText.directFailure || null,
        },
    });
    captionAttempts.push({
        source: "content-page",
        ok: !!tabText.ok,
        reason: tabText.reason || "",
        format: tabText.format || "",
        contentType: tabText.contentType || "",
        responseLength: tabText.text ? tabText.text.length : 0,
        attempts: tabText.attempts || [],
        contentBuild: tabText.contentBuild || "",
        transport: tabText.transport || "",
        directFailure: tabText.directFailure || null,
    });
    if (tabText.ok && tabText.text) {
        const parsed = parseCaptionText(tabText.text);
        if (parsed.transcript) {
            return {
                ok: true,
                attempted: true,
                transcript: parsed.transcript,
                languageCode: tabText.languageCode || "",
                isAutoGenerated: tabText.kind === "asr",
                lineCount: parsed.transcript.split("\n").filter(Boolean).length,
                trackCount: tracks.length,
                selectedTrack: { languageCode: tabText.languageCode || "", kind: tabText.kind || "" },
                captionFormat: tabText.format || "content-page",
                captionParser: parsed.parser,
                captionAttempts,
                source: "content-page-text",
            };
        }
    }

    const domTranscript = await fetchTranscriptDomFromTab(options.tabId, options.videoId);
    captionAttempts.push({
        source: "content-transcript-dom",
        ok: !!domTranscript.ok,
        reason: domTranscript.reason || "",
        lineCount: domTranscript.lineCount || 0,
        attempts: domTranscript.attempts || [],
        contentBuild: domTranscript.contentBuild || "",
        transport: domTranscript.transport || "",
        directFailure: domTranscript.directFailure || null,
    });
    if (domTranscript.ok && domTranscript.transcript) {
        return {
            ok: true,
            attempted: true,
            transcript: domTranscript.transcript,
            languageCode: "",
            isAutoGenerated: false,
            lineCount: domTranscript.lineCount || domTranscript.transcript.split("\n").filter(Boolean).length,
            trackCount: tracks.length,
            selectedTrack: captionTrackDiagnostics([tracksWithUrls[0]])[0],
            captionFormat: "dom",
            captionVariant: domTranscript.source || "transcript-dom",
            captionParser: "dom",
            captionAttempts,
            contentBuild: domTranscript.contentBuild || "",
            source: "content-transcript-dom",
        };
    }

    return {
        ok: false,
        attempted: true,
        reason: "caption-empty",
        trackCount: tracks.length,
        selectedTrack: captionTrackDiagnostics([tracksWithUrls[0]])[0],
        domLookup: {
            ok: !!domTranscript.ok,
            attempted: !!domTranscript.attempted,
            reason: domTranscript.reason || "",
            lineCount: domTranscript.lineCount || 0,
            attempts: domTranscript.attempts || [],
            segmentCount: domTranscript.segmentCount || 0,
            contentBuild: domTranscript.contentBuild || "",
            transport: domTranscript.transport || "",
            directFailure: domTranscript.directFailure || null,
        },
        captionAttempts,
    };
}

async function fetchCaptionTracksFromTab(tabId) {
    if (!tabId || !browser.tabs || !browser.tabs.sendMessage) {
        return { ok: false, attempted: false, reason: "tab-caption-unavailable" };
    }
    try {
        const response = await browser.tabs.sendMessage(tabId, { type: "getYouYakuCaptionTracks" });
        if (response && response.ok && Array.isArray(response.tracks) && response.tracks.length) {
            return {
                ok: true,
                attempted: true,
                tracks: response.tracks,
                trackCount: response.tracks.length,
                trackDiagnostics: captionTrackDiagnostics(response.tracks),
                contentBuild: response.contentBuild || "",
            };
        }
        return {
            ok: false,
            attempted: true,
            reason: response && response.reason ? response.reason : "tab-caption-tracks-not-found",
            trackCount: response && Array.isArray(response.tracks) ? response.tracks.length : 0,
            trackDiagnostics: response && Array.isArray(response.tracks) ? captionTrackDiagnostics(response.tracks) : [],
            contentBuild: response && response.contentBuild ? response.contentBuild : "",
        };
    } catch (err) {
        return { ok: false, attempted: true, reason: `tab-caption-error:${String(err)}` };
    }
}

function normalizeCaptionTextResponse(response, fallbackReason) {
    if (response && response.ok && response.text) {
        return {
            ok: true,
            attempted: true,
            text: response.text,
            attempts: response.attempts || [],
            format: response.format || "",
            contentType: response.contentType || "",
            languageCode: response.languageCode || "",
            kind: response.kind || "",
            contentBuild: response.contentBuild || "",
            transport: response.transport || "",
        };
    }
    if (!response) {
        return {
            ok: false,
            attempted: true,
            reason: fallbackReason,
            attempts: [],
            contentBuild: "",
        };
    }
    return {
        ok: false,
        attempted: true,
        reason: response.reason || fallbackReason,
        attempts: response.attempts || [],
        contentBuild: response.contentBuild || "",
        transport: response.transport || "",
    };
}

async function fetchCaptionTextFromTab(tabId, tracks, language, videoId = "") {
    if (!tabId || !browser.tabs || !browser.tabs.sendMessage) {
        return normalizeCaptionTextResponse(null, "tab-caption-text-unavailable");
    }
    try {
        const response = await withTimeout(
            browser.tabs.sendMessage(tabId, {
                type: "fetchYouYakuCaptionText",
                language,
                tracks: tracks.map((track) => ({
                    baseUrl: track.baseUrl,
                    languageCode: track.languageCode || "",
                    kind: track.kind || "",
                    name: track.name || null,
                    isTranslatable: !!track.isTranslatable,
                })),
            }),
            8000,
            "tab-caption-text-direct-timeout"
        );
        return normalizeCaptionTextResponse(response, "tab-caption-text-no-response");
    } catch (err) {
        return normalizeCaptionTextResponse(null, `tab-caption-text-error:${String(err)}`);
    }
}

function normalizeTranscriptDomResponse(response, fallbackReason) {
    if (response && response.ok && response.text) {
        return {
            ok: true,
            attempted: true,
            transcript: response.text,
            lineCount: response.lineCount || response.text.split("\n").filter(Boolean).length,
            source: response.source || "transcript-dom",
            attempts: response.attempts || [],
            segmentCount: response.segmentCount || 0,
            contentBuild: response.contentBuild || "",
            transport: response.transport || "",
        };
    }
    if (!response) {
        return { ok: false, attempted: true, reason: fallbackReason, attempts: [], contentBuild: "" };
    }
    return {
        ok: false,
        attempted: true,
        reason: response.reason || fallbackReason,
        attempts: response.attempts || [],
        segmentCount: response.segmentCount || 0,
        contentBuild: response.contentBuild || "",
        transport: response.transport || "",
    };
}

function withTimeout(promise, timeoutMs, reason) {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            reject(new Error(reason));
        }, timeoutMs);
        promise.then(
            (value) => {
                clearTimeout(timeout);
                resolve(value);
            },
            (err) => {
                clearTimeout(timeout);
                reject(err);
            }
        );
    });
}

async function fetchTranscriptDomFromTab(tabId, videoId) {
    const canDirect = !!(tabId && browser.tabs && browser.tabs.sendMessage);
    await appendLog({ source: "background", event: "transcript-dom-path", videoId, details: { tabId: tabId || null, canDirect } });
    if (canDirect) {
        try {
            const response = await withTimeout(
                browser.tabs.sendMessage(tabId, { type: "fetchYouYakuTranscriptDom", videoId }),
                14000,
                "transcript-dom-direct-timeout"
            );
            await appendLog({ source: "background", event: "transcript-dom-direct", videoId, details: { hasResponse: !!response, ok: !!(response && response.ok), reason: (response && response.reason) || "", lineCount: (response && response.lineCount) || 0, attempts: (response && response.attempts) || [] } });
            if (response) {
                return normalizeTranscriptDomResponse(response, "transcript-dom-no-response");
            }
        } catch (err) {
            await appendLog({ source: "background", event: "transcript-dom-direct-error", videoId, details: { error: String(err) } });
        }
    }
    return normalizeTranscriptDomResponse(null, "transcript-dom-direct-unavailable");
}

async function fetchCaptionTranscript(videoId, url, language, options = {}) {
    const watchUrl = url || `https://www.youtube.com/watch?v=${videoId}`;

    // content script が watch ページ上で取得済みの字幕があれば最優先で使う（往復なし）。
    if (typeof options.transcript === "string" && options.transcript.trim()) {
        const inline = options.transcript.trim();
        const lineCount = inline.split("\n").filter(Boolean).length;
        await appendLog({ source: "background", event: "caption-inline-used", videoId, url: watchUrl, details: { lineCount } });
        return {
            ok: true,
            transcript: inline,
            lineCount,
            languageCode: "",
            isAutoGenerated: false,
            source: "content-inline",
            captionFormat: "dom",
            captionParser: "dom",
        };
    }

    // 通常の要約は content script が1回だけ取得したDOM字幕を必須とする。
    // DOM再取得や timedtext / InnerTube は診断ベンチマークから明示された場合だけ実行する。
    if (!options.allowFallback) {
        return {
            ok: false,
            attempted: true,
            reason: options.transcriptStatus && options.transcriptStatus.reason
                ? options.transcriptStatus.reason
                : "inline-transcript-required",
            source: "content-inline-required",
        };
    }

    // DOM 文字起こしパネルを最優先（PO Token 不要の唯一の安定経路）。
    // 成功したら PO でブロックされる timedtext/InnerTube/tlang 経路は試さない（遅延と 429 回避）。
    const domFirst = await fetchTranscriptDomFromTab(options.tabId, videoId);
    await appendLog({
        source: "background",
        event: domFirst.ok ? "caption-dom-first-ok" : "caption-dom-first-failed",
        videoId,
        url: watchUrl,
        details: domFirst.ok
            ? { lineCount: domFirst.lineCount || 0, source: domFirst.source || "" }
            : {
                reason: domFirst.reason || "",
                segmentCount: domFirst.segmentCount || 0,
                attempts: domFirst.attempts || [],
            },
    });
    if (domFirst.ok && domFirst.transcript) {
        return {
            ok: true,
            transcript: domFirst.transcript,
            lineCount: domFirst.lineCount || domFirst.transcript.split("\n").filter(Boolean).length,
            languageCode: domFirst.languageCode || "",
            isAutoGenerated: false,
            source: domFirst.source || "transcript-dom-first",
            captionFormat: "dom",
            captionParser: "dom",
        };
    }

    let pageFailure = null;
    let innertubeFailure = null;
    let watchHtml = "";
    try {
        await appendLog({
            source: "background",
            event: "caption-watch-fetch-start",
            videoId,
            url: watchUrl,
            details: { language, tabId: options.tabId || null },
        });
        const pageResponse = await fetch(watchUrl, { credentials: "include" });
        if (!pageResponse.ok) {
            pageFailure = { ok: false, attempted: true, reason: `watch-page-http-${pageResponse.status}` };
        } else {
            const html = await pageResponse.text();
            watchHtml = html;
            const jsonText = balancedJsonAfter(html, "ytInitialPlayerResponse");
            if (!jsonText) {
                pageFailure = { ok: false, attempted: true, reason: "player-response-not-found" };
            } else {
                const player = JSON.parse(jsonText);
                const tracks = player.captions &&
                    player.captions.playerCaptionsTracklistRenderer &&
                    player.captions.playerCaptionsTracklistRenderer.captionTracks;
                await appendLog({
                    source: "background",
                    event: "caption-watch-fetch-tracks",
                    videoId,
                    url: watchUrl,
                    details: {
                        trackCount: Array.isArray(tracks) ? tracks.length : 0,
                        tracks: captionTrackDiagnostics(tracks),
                    },
                });
                const transcript = await fetchTranscriptFromTracks(tracks, language, { tabId: options.tabId, videoId, url: watchUrl });
                if (transcript.ok) {
                    transcript.source = "watch-fetch";
                    await appendLog({
                        source: "background",
                        event: "caption-transcript-ok",
                        videoId,
                        url: watchUrl,
                        details: {
                            source: transcript.source,
                            languageCode: transcript.languageCode,
                            lineCount: transcript.lineCount,
                            selectedTrack: transcript.selectedTrack,
                            captionFormat: transcript.captionFormat,
                            captionParser: transcript.captionParser,
                        },
                    });
                    return transcript;
                }
                pageFailure = transcript;
            }
        }
    } catch (err) {
        pageFailure = { ok: false, attempted: true, reason: String(err) };
    }

    const innertubeTracks = await fetchInnertubeCaptionTracks(videoId, watchHtml);
    await appendLog({
        source: "background",
        event: innertubeTracks.ok ? "caption-innertube-tracks-ok" : "caption-innertube-tracks-failed",
        videoId,
        url: watchUrl,
        details: innertubeTracks.ok
            ? {
                trackCount: innertubeTracks.trackCount || 0,
                tracks: innertubeTracks.trackDiagnostics || [],
                translationLanguageCount: innertubeTracks.translationLanguageCount || 0,
                playabilityStatus: innertubeTracks.playabilityStatus || "",
                clientName: innertubeTracks.clientName || "",
                clientVersion: innertubeTracks.clientVersion || "",
                contextSource: innertubeTracks.contextSource || "",
                attempts: innertubeTracks.attempts || [],
            }
            : {
                reason: innertubeTracks.reason || "",
                attempted: !!innertubeTracks.attempted,
                httpStatus: innertubeTracks.httpStatus || null,
                playabilityReason: innertubeTracks.playabilityReason || "",
                attempts: innertubeTracks.attempts || [],
            },
    });
    if (innertubeTracks.ok) {
        const transcript = await fetchTranscriptFromTracks(innertubeTracks.tracks, language, { tabId: options.tabId, videoId, url: watchUrl });
        if (transcript.ok) {
            transcript.source = "innertube-player";
            await appendLog({
                source: "background",
                event: "caption-transcript-ok",
                videoId,
                url: watchUrl,
                details: {
                    source: transcript.source,
                    languageCode: transcript.languageCode,
                    lineCount: transcript.lineCount,
                    selectedTrack: transcript.selectedTrack,
                    captionFormat: transcript.captionFormat,
                    captionParser: transcript.captionParser,
                },
            });
            return transcript;
        }
        innertubeFailure = transcript;
        await appendLog({
            source: "background",
            event: "caption-transcript-failed",
            videoId,
            url: watchUrl,
            details: {
                source: "innertube-player",
                reason: transcript.reason,
                selectedTrack: transcript.selectedTrack || null,
                trackCount: transcript.trackCount || 0,
                captionAttempts: transcript.captionAttempts || [],
            },
        });
    } else {
        innertubeFailure = innertubeTracks;
    }

    const tabTracks = await fetchCaptionTracksFromTab(options.tabId);
    await appendLog({
        source: "background",
        event: tabTracks.ok ? "caption-tab-tracks-ok" : "caption-tab-tracks-failed",
        videoId,
        url: watchUrl,
        details: tabTracks.ok
            ? { trackCount: tabTracks.trackCount || 0, tracks: tabTracks.trackDiagnostics || [] }
            : { reason: tabTracks.reason, trackCount: tabTracks.trackCount || 0, tracks: tabTracks.trackDiagnostics || [] },
    });
    if (tabTracks.ok) {
        const transcript = await fetchTranscriptFromTracks(tabTracks.tracks, language, { tabId: options.tabId, videoId, url: watchUrl });
        if (transcript.ok) {
            transcript.source = "content-page";
            transcript.contentBuild = tabTracks.contentBuild || "";
            await appendLog({
                source: "background",
                event: "caption-transcript-ok",
                videoId,
                url: watchUrl,
                details: {
                    source: transcript.source,
                    languageCode: transcript.languageCode,
                    lineCount: transcript.lineCount,
                    selectedTrack: transcript.selectedTrack,
                    captionFormat: transcript.captionFormat,
                    captionParser: transcript.captionParser,
                },
            });
            return transcript;
        }
        await appendLog({
            source: "background",
            event: "caption-transcript-failed",
            videoId,
            url: watchUrl,
            details: {
                source: "content-page",
                reason: transcript.reason,
                selectedTrack: transcript.selectedTrack || null,
                trackCount: transcript.trackCount || 0,
                captionAttempts: transcript.captionAttempts || [],
            },
        });
        return {
            ...transcript,
            fallbackSource: "content-page",
            firstFailure: pageFailure,
            innertubeFailure,
        };
    }

    await appendLog({
        source: "background",
        event: "caption-fetch-failed-final",
        videoId,
        url: watchUrl,
        details: {
            firstReason: pageFailure && pageFailure.reason ? pageFailure.reason : "",
            innertubeReason: innertubeFailure && innertubeFailure.reason ? innertubeFailure.reason : "",
            fallbackReason: tabTracks.reason || "",
            fallbackAttempted: !!tabTracks.attempted,
        },
    });
    return {
        ...(pageFailure || { ok: false, attempted: true, reason: "caption-unavailable" }),
        innertubeFailure,
        fallbackFailure: tabTracks,
    };
}

async function summarize(request) {
    const cfg = await loadConfig();
    const detail = !!request.detail;
    await appendLog({ source: "background", event: "summarize-start", videoId: request.videoId, url: request.url, details: { detail, refresh: !!request.refresh } });
    const captions = await fetchCaptionTranscript(request.videoId, request.url, cfg.language, {
        tabId: request.tabId,
        transcript: request.transcript,
        transcriptStatus: request.transcriptStatus || null,
        allowFallback: false,
    });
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
    const captionFingerprint = transcriptFingerprint(captions.transcript);
    const key = cacheKeyFor(request.videoId, cfg, detail, sourceMode, captionFingerprint);

    // キャッシュ（再生成・詳細要求時はバイパス）。
    if (cfg.cacheEnabled && !request.refresh) {
        const cached = await readCache(key, cfg.cacheTtlHours);
        if (cached != null) {
            await appendLog({ source: "background", event: "cache-hit", videoId: request.videoId, url: request.url, details: { sourceMode, detail, cacheSchema: CACHE_SCHEMA_VERSION, captionFingerprint } });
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
            apiMode: "generateContent",
        };

        let response;
        try {
            await appendLog({ source: "background", event: "native-request", videoId: request.videoId, url: request.url, details: { model: cfg.geminiModel, sourceMode, transcriptLineCount: captions.lineCount } });
            response = await browser.runtime.sendNativeMessage(nativeMessage);
        } catch (err) {
            await appendLog({ source: "background", event: "native-error", videoId: request.videoId, url: request.url, details: { error: String(err) } });
            return { ok: false, errorKind: "native", error: String(err) };
        }

        await appendLog({
            source: "background",
            event: "native-response",
            videoId: request.videoId,
            url: request.url,
            details: {
                ok: !!(response && response.ok),
                errorKind: response && response.errorKind,
                httpStatus: response && response.httpStatus,
                retryAfter: response && response.retryAfter,
                quotaResetAt: response && response.quotaResetAt,
                queueWaitMs: response && response.queueWaitMs,
                quotaDiagnostics: response && response.quotaDiagnostics,
                nativeBuild: response && response.nativeBuild,
            },
        });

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

async function runDiagnosticBenchmark(request) {
    const definition = BENCHMARK_DEFINITIONS[request.mode];
    const processStartedMs = Date.now();
    const tasks = [];
    if (!definition) {
        return {
            ok: false,
            errorKind: "unknown",
            error: "unknown benchmark mode",
            backgroundBuild: BACKGROUND_BUILD,
        };
    }

    const cfg = await loadConfig();
    const videoId = request.videoId || "";
    const url = request.url || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : "");
    const detail = false;
    let captions = null;
    let transcript = "";

    await appendLog({
        source: "background",
        event: "diagnostic-benchmark-start",
        videoId,
        url,
        details: { mode: request.mode, label: definition.label, model: cfg.geminiModel },
    });

    if (definition.needsCaption) {
        const captionStartedMs = Date.now();
        captions = await fetchCaptionTranscript(videoId, url, cfg.language, {
            tabId: request.tabId,
            allowFallback: true,
        });
        tasks.push(timedTask("字幕取得", captionStartedMs, {
            ok: !!captions.ok,
            lineCount: captions.lineCount || 0,
            languageCode: captions.languageCode || "",
            reason: captions.reason || "",
        }));
        if (!captions.ok) {
            const completedMs = Date.now();
            const result = {
                ok: false,
                mode: request.mode,
                label: definition.label,
                errorKind: "caption-unavailable",
                error: "この動画では字幕を取得できませんでした。",
                sourceMode: definition.sourceMode,
                startedAt: formatLocalTimestamp(new Date(processStartedMs)),
                completedAt: formatLocalTimestamp(new Date(completedMs)),
                durationMs: completedMs - processStartedMs,
                tasks,
                captionStatus: captions,
                backgroundBuild: BACKGROUND_BUILD,
            };
            await appendLog({ source: "background", event: "diagnostic-benchmark-done", videoId, url, details: result });
            return result;
        }
        transcript = captions.transcript;
    }

    const nativeStartedMs = Date.now();
    const nativeResponse = await browser.runtime.sendNativeMessage({
        type: "summarize",
        url,
        model: cfg.geminiModel,
        prompt: buildPrompt(cfg, detail, definition.sourceMode),
        language: cfg.language,
        transcript,
        sourceMode: definition.sourceMode,
        apiMode: definition.apiMode,
    });
    tasks.push(timedTask("Gemini API 要約", nativeStartedMs, {
        ok: !!(nativeResponse && nativeResponse.ok),
        apiMode: definition.apiMode,
        sourceMode: definition.sourceMode,
        httpStatus: nativeResponse && nativeResponse.httpStatus ? nativeResponse.httpStatus : null,
        errorKind: nativeResponse && nativeResponse.errorKind ? nativeResponse.errorKind : "",
        apiDurationMs: nativeResponse && nativeResponse.apiDurationMs ? nativeResponse.apiDurationMs : null,
    }));

    const completedMs = Date.now();
    const result = {
        ok: !!(nativeResponse && nativeResponse.ok),
        mode: request.mode,
        label: definition.label,
        sourceMode: definition.sourceMode,
        apiMode: definition.apiMode,
        model: cfg.geminiModel,
        videoId,
        url,
        startedAt: formatLocalTimestamp(new Date(processStartedMs)),
        completedAt: formatLocalTimestamp(new Date(completedMs)),
        durationMs: completedMs - processStartedMs,
        tasks,
        text: nativeResponse && nativeResponse.text ? nativeResponse.text : "",
        errorKind: nativeResponse && nativeResponse.errorKind ? nativeResponse.errorKind : "",
        error: nativeResponse && nativeResponse.error ? nativeResponse.error : "",
        httpStatus: nativeResponse && nativeResponse.httpStatus ? nativeResponse.httpStatus : null,
        retryAfter: nativeResponse && nativeResponse.retryAfter ? nativeResponse.retryAfter : null,
        queueWaitMs: nativeResponse && nativeResponse.queueWaitMs ? nativeResponse.queueWaitMs : 0,
        quotaDiagnostics: nativeResponse && nativeResponse.quotaDiagnostics ? nativeResponse.quotaDiagnostics : [],
        nativeBuild: nativeResponse && nativeResponse.nativeBuild ? nativeResponse.nativeBuild : "",
        backgroundBuild: BACKGROUND_BUILD,
    };
    await appendLog({ source: "background", event: "diagnostic-benchmark-done", videoId, url, details: result });
    return result;
}

function startDiagnosticBenchmarkJob(request) {
    const jobId = `benchmark:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const startedAt = Date.now();
    jobs.set(jobId, { status: "pending", startedAt });
    runDiagnosticBenchmark(request)
        .then((result) => {
            jobs.set(jobId, { status: "done", startedAt, result });
        })
        .catch((err) => {
            const completedMs = Date.now();
            jobs.set(jobId, {
                status: "done",
                startedAt,
                result: {
                    ok: false,
                    errorKind: "unknown",
                    error: String(err),
                    startedAt: formatLocalTimestamp(new Date(startedAt)),
                    completedAt: formatLocalTimestamp(new Date(completedMs)),
                    durationMs: completedMs - startedAt,
                    backgroundBuild: BACKGROUND_BUILD,
                },
            });
        });
    return Promise.resolve({ ok: false, errorKind: "pending", jobId, backgroundBuild: BACKGROUND_BUILD });
}

function getDiagnosticBenchmarkJob(jobId) {
    return getSummaryJob(jobId);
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
                queueWaitMs: finalResult.queueWaitMs || 0,
                quotaDiagnostics: finalResult.quotaDiagnostics || [],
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

browser.runtime.onMessage.addListener((request, sender) => {
    if (request && !request.tabId && sender && sender.tab && sender.tab.id) {
        request = { ...request, tabId: sender.tab.id };
    }
    switch (request && request.type) {
        case "summarize":
            return startSummaryJob(request);
        case "getSummaryJob":
            return getSummaryJob(request.jobId);
        case "startDiagnosticBenchmark":
            return startDiagnosticBenchmarkJob(request);
        case "getDiagnosticBenchmarkJob":
            return getDiagnosticBenchmarkJob(request.jobId);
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
