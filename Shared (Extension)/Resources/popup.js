// YouYakuTube popup（設定 UI）
// API キーはネイティブ（Keychain）へ、非機密設定は storage.local へ保存する。

"use strict";

const DEV_BUILD = "popup-20260716-gemini-31-lite";

const DEFAULTS = {
    geminiModel: "gemini-3.1-flash-lite",
    customPrompt: "",
    cacheEnabled: true,
    autoOpenYouTubeGemini: true,
    autoClickYouTubeGeminiSummary: true,
    pauseOnWatchOpen: true,
};

const $ = (id) => document.getElementById(id);
let benchmarkTabId = null;

function setStatus(el, text, kind) {
    el.textContent = text;
    el.className = "status" + (kind ? " " + kind : "");
}

async function sendNative(message) {
    try {
        return await browser.runtime.sendNativeMessage(message);
    } catch (err) {
        return { ok: false, error: String(err) };
    }
}

async function refreshKeyStatus() {
    const res = await sendNative({ type: "getStatus" });
    if (res && res.ok && res.hasApiKey) {
        setStatus($("key-status"), "設定済み", "ok");
    } else {
        setStatus($("key-status"), "未設定", "warn");
    }
    const pathEl = $("log-path");
    if (pathEl && res && res.logPath) {
        pathEl.textContent = `ログパス: ${res.logPath}${res.logFileExists ? "" : "（未生成）"}`;
    }
}

async function loadSettings() {
    const cfg = { ...DEFAULTS, ...(await browser.storage.local.get(Object.keys(DEFAULTS))) };
    if (cfg.geminiModel === "gemini-3.5-flash") {
        cfg.geminiModel = DEFAULTS.geminiModel;
        await browser.storage.local.set({ geminiModel: cfg.geminiModel });
    }
    $("model").value = cfg.geminiModel;
    $("prompt").value = cfg.customPrompt;
    $("cache-enabled").checked = cfg.cacheEnabled;
    $("auto-open-youtube-gemini").checked = cfg.autoOpenYouTubeGemini;
    $("auto-click-youtube-gemini-summary").checked = cfg.autoClickYouTubeGeminiSummary;
    $("pause-on-watch-open").checked = cfg.pauseOnWatchOpen;
}

function showVersion() {
    const manifest = browser.runtime.getManifest();
    $("version-note").textContent = `v${manifest.version} / ${DEV_BUILD}`;
}

function formatLogs(logs) {
    if (!Array.isArray(logs) || !logs.length) return "ログはまだありません。";
    return logs.map((entry) => {
        const head = [entry.ts, entry.source, entry.event, entry.videoId].filter(Boolean).join(" | ");
        const details = entry.details && Object.keys(entry.details).length
            ? `\n${JSON.stringify(entry.details, null, 2)}`
            : "";
        return `${head}${details}`;
    }).join("\n\n");
}

async function refreshLogs() {
    try {
        const res = await browser.runtime.sendMessage({ type: "getLogs", limit: 120 });
        $("log-details").textContent = formatLogs(res && res.logs ? res.logs : []);
    } catch (err) {
        $("log-details").textContent = `log fetch failed: ${String(err)}`;
    }
}

async function refreshDebugStatus() {
    try {
        const res = await browser.runtime.sendMessage({ type: "debugStatus" });
        const nativeBuild = res && res.native && res.native.nativeBuild ? res.native.nativeBuild : "native?";
        const hasKey = res && res.native && res.native.hasApiKey ? "key:on" : "key:off";
        $("debug-note").textContent = `${res && res.backgroundBuild ? res.backgroundBuild : "bg?"} / ${nativeBuild} / ${hasKey}`;
        $("debug-details").textContent = JSON.stringify({
            route: res && res.route ? res.route : null,
            config: res && res.config ? res.config : null,
            cache: res && res.cache ? res.cache : null,
            inFlightCount: res && typeof res.inFlightCount === "number" ? res.inFlightCount : null,
            jobs: res && res.jobs ? res.jobs : [],
            lastJob: res && res.lastJob ? res.lastJob : null,
        }, null, 2);
    } catch (err) {
        $("debug-note").textContent = `diagnostics failed: ${String(err)}`;
        $("debug-details").textContent = String(err);
    }
}

function extractVideoId(href) {
    if (!href) return null;
    let url;
    try {
        url = new URL(href);
    } catch (_) {
        return null;
    }
    const v = url.searchParams.get("v");
    if (v && /^[\w-]{11}$/.test(v)) return v;
    const pathMatch = url.pathname.match(/\/(?:shorts|embed)\/([\w-]{11})/);
    if (pathMatch) return pathMatch[1];
    if (url.hostname === "youtu.be") {
        const id = url.pathname.slice(1, 12);
        if (/^[\w-]{11}$/.test(id)) return id;
    }
    return null;
}

function canonicalWatchUrl(videoId) {
    return `https://www.youtube.com/watch?v=${videoId}`;
}

async function loadActiveBenchmarkUrl() {
    try {
        if (!browser.tabs || !browser.tabs.query) return;
        const tabs = await browser.tabs.query({ active: true, currentWindow: true });
        const tab = tabs && tabs[0];
        benchmarkTabId = tab && typeof tab.id === "number" ? tab.id : null;
        if (tab && tab.url && extractVideoId(tab.url)) {
            $("benchmark-url").value = canonicalWatchUrl(extractVideoId(tab.url));
        }
    } catch (_) {
        // The user can paste a URL manually if tab access is unavailable.
    }
}

function formatDuration(ms) {
    if (typeof ms !== "number") return "-";
    return `${(ms / 1000).toFixed(2)}s`;
}

function formatBenchmarkTiming(result) {
    if (!result) return "未実行";
    const lines = [
        `${result.label || result.mode || "benchmark"}`,
        `開始: ${result.startedAt || "-"}`,
        `完了: ${result.completedAt || "-"}`,
        `合計: ${formatDuration(result.durationMs)}`,
        `結果: ${result.ok ? "ok" : "failed"}${result.errorKind ? ` (${result.errorKind})` : ""}`,
    ];
    if (Array.isArray(result.tasks)) {
        for (const task of result.tasks) {
            lines.push("");
            lines.push(`[${task.name}]`);
            lines.push(`開始: ${task.startedAt || "-"}`);
            lines.push(`完了: ${task.completedAt || "-"}`);
            lines.push(`所要: ${formatDuration(task.durationMs)}`);
            if (task.apiDurationMs != null) lines.push(`API所要: ${formatDuration(task.apiDurationMs)}`);
            if (task.lineCount) lines.push(`字幕行数: ${task.lineCount}`);
            if (task.languageCode) lines.push(`字幕言語: ${task.languageCode}`);
            if (task.httpStatus) lines.push(`HTTP: ${task.httpStatus}`);
            if (task.errorKind) lines.push(`エラー: ${task.errorKind}`);
            if (task.reason) lines.push(`理由: ${task.reason}`);
        }
    }
    return lines.join("\n");
}

async function pollBenchmarkJob(jobId) {
    for (let i = 0; i < 160; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const res = await browser.runtime.sendMessage({ type: "getDiagnosticBenchmarkJob", jobId });
        if (res && res.errorKind === "pending") {
            $("benchmark-status").textContent = `実行中... ${i + 1}`;
            continue;
        }
        return res;
    }
    return { ok: false, errorKind: "network", error: "benchmark job timed out" };
}

async function startBenchmark(mode) {
    const rawUrl = $("benchmark-url").value.trim();
    const videoId = extractVideoId(rawUrl);
    if (!videoId) {
        setStatus($("benchmark-status"), "YouTube 動画 URL を入力してください", "warn");
        return;
    }
    const url = canonicalWatchUrl(videoId);
    $("benchmark-url").value = url;
    $("benchmark-timing").textContent = "開始中...";
    $("benchmark-result").textContent = "生成中...";
    setStatus($("benchmark-status"), "実行中", "ok");

    let response;
    try {
        response = await browser.runtime.sendMessage({
            type: "startDiagnosticBenchmark",
            mode,
            videoId,
            url,
            tabId: benchmarkTabId,
        });
        if (response && response.errorKind === "pending" && response.jobId) {
            response = await pollBenchmarkJob(response.jobId);
        }
    } catch (err) {
        response = { ok: false, errorKind: "unknown", error: String(err) };
    }

    $("benchmark-timing").textContent = formatBenchmarkTiming(response);
    $("benchmark-result").textContent = response && response.text
        ? response.text
        : (response && response.error ? response.error : JSON.stringify(response, null, 2));
    setStatus($("benchmark-status"), response && response.ok ? "完了" : "失敗", response && response.ok ? "ok" : "warn");
    refreshLogs();
    refreshDebugStatus();
}

async function init() {
    showVersion();
    await Promise.all([refreshKeyStatus(), loadSettings(), refreshDebugStatus(), refreshLogs()]);

    // 検証(ベンチマーク)機能は無効化（②字幕要約に集中するため）。UI もコメントアウト済み。
    // $("benchmark-interactions-url").addEventListener("click", () => startBenchmark("interactions-url"));
    // $("benchmark-interactions-caption").addEventListener("click", () => startBenchmark("interactions-caption"));
    // $("benchmark-generate-caption").addEventListener("click", () => startBenchmark("generate-caption"));

    $("refresh-logs").addEventListener("click", refreshLogs);

    $("copy-logs").addEventListener("click", async (event) => {
        try {
            await navigator.clipboard.writeText($("log-details").textContent || "");
            event.target.textContent = "コピー済み";
            setTimeout(() => { event.target.textContent = "コピー"; }, 1200);
        } catch (_) {
            event.target.textContent = "失敗";
            setTimeout(() => { event.target.textContent = "コピー"; }, 1200);
        }
    });

    $("clear-logs").addEventListener("click", async () => {
        try {
            const res = await browser.runtime.sendMessage({ type: "clearLogs" });
            if (res && res.ok) {
                $("log-details").textContent = "ログはまだありません。";
            } else {
                $("log-details").textContent = `log clear failed: ${JSON.stringify(res)}`;
            }
        } catch (err) {
            $("log-details").textContent = `log clear failed: ${String(err)}`;
        }
    });

    $("save-key").addEventListener("click", async () => {
        const key = $("api-key").value.trim();
        if (!key) {
            setStatus($("key-status"), "キーを入力してください", "warn");
            return;
        }
        const res = await sendNative({ type: "setApiKey", apiKey: key });
        if (res && res.ok) {
            $("api-key").value = "";
            setStatus($("key-status"), "保存しました", "ok");
        } else {
            setStatus($("key-status"), "保存に失敗しました", "warn");
        }
    });

    $("delete-key").addEventListener("click", async () => {
        await sendNative({ type: "deleteApiKey" });
        await refreshKeyStatus();
    });

    $("reset-prompt").addEventListener("click", () => {
        $("prompt").value = "";
    });

    $("clear-cache").addEventListener("click", async () => {
        const res = await browser.runtime.sendMessage({ type: "clearCache" });
        setStatus($("saved-note"), res && res.ok ? `キャッシュ削除（${res.cleared}件）` : "削除失敗", "ok");
    });

    $("save-settings").addEventListener("click", async () => {
        const model = $("model").value.trim() || DEFAULTS.geminiModel;
        await browser.storage.local.set({
            geminiModel: model,
            customPrompt: $("prompt").value,
            cacheEnabled: $("cache-enabled").checked,
            autoOpenYouTubeGemini: $("auto-open-youtube-gemini").checked,
            autoClickYouTubeGeminiSummary: $("auto-click-youtube-gemini-summary").checked,
            pauseOnWatchOpen: $("pause-on-watch-open").checked,
        });
        setStatus($("saved-note"), "保存しました", "ok");
    });
}

init();
