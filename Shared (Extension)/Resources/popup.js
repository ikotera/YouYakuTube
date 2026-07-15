// YouYakuTube popup（設定 UI）
// API キーはネイティブ（Keychain）へ、非機密設定は storage.local へ保存する。

"use strict";

const DEV_BUILD = "dev-20260715-2225";

const DEFAULTS = {
    geminiModel: "gemini-3.5-flash",
    customPrompt: "",
    cacheEnabled: true,
    autoOpenYouTubeGemini: true,
    autoClickYouTubeGeminiSummary: true,
    pauseOnWatchOpen: true,
};

const $ = (id) => document.getElementById(id);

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
}

async function loadSettings() {
    const cfg = { ...DEFAULTS, ...(await browser.storage.local.get(Object.keys(DEFAULTS))) };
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

async function init() {
    showVersion();
    await Promise.all([refreshKeyStatus(), loadSettings(), refreshDebugStatus(), refreshLogs()]);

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
