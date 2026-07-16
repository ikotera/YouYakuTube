// YouYakuTube popup（設定 UI）
// API キーはネイティブ（Keychain）へ、非機密設定は storage.local へ保存する。

"use strict";

const DEV_BUILD = "popup-20260717-ios-keychain-v3";
const DEFAULTS = {
    geminiModel: "gemini-3.1-flash-lite",
    customPrompt: "",
    customDetailPrompt: "",
    cacheEnabled: true,
    autoSummarizeOnWatchOpen: true,
    pauseOnWatchOpen: true,
    debugMode: false,
};

const $ = (id) => document.getElementById(id);
let debugDataLoaded = false;

// 状態表示の色と文言を同時に更新し、成功・注意の表現を各処理で統一する。
function setStatus(el, text, kind) {
    if (!el) return;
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

function showVersion() {
    const manifest = browser.runtime.getManifest();
    $("version-note").textContent = `v${manifest.version}`;
}

function applyDebugMode(enabled) {
    document.body.classList.toggle("debug-mode", !!enabled);
    // ログやKeychain状態は取得コストがあるため、デバッグ表示を初めて開いた時だけ読む。
    if (enabled && !debugDataLoaded) {
        debugDataLoaded = true;
        Promise.all([refreshKeyStatus(), refreshDebugStatus(), refreshLogs()]);
    }
}

async function loadSettings() {
    // 非機密設定は WebExtension 共通の storage.local へ保存する。
    const cfg = { ...DEFAULTS, ...(await browser.storage.local.get(Object.keys(DEFAULTS))) };
    if (cfg.geminiModel === "gemini-3.5-flash") {
        cfg.geminiModel = DEFAULTS.geminiModel;
        await browser.storage.local.set({ geminiModel: cfg.geminiModel });
    }
    $("model").value = cfg.geminiModel;
    $("prompt").value = cfg.customPrompt;
    $("detail-prompt").value = cfg.customDetailPrompt;
    $("cache-enabled").checked = cfg.cacheEnabled;
    $("auto-summarize-on-watch-open").checked = cfg.autoSummarizeOnWatchOpen;
    $("pause-on-watch-open").checked = cfg.pauseOnWatchOpen;
    $("debug-mode").checked = cfg.debugMode;
    applyDebugMode(cfg.debugMode);
}

async function saveSettings() {
    const model = $("model").value.trim() || DEFAULTS.geminiModel;
    const settings = {
        geminiModel: model,
        customPrompt: $("prompt").value,
        customDetailPrompt: $("detail-prompt").value,
        cacheEnabled: $("cache-enabled").checked,
        autoSummarizeOnWatchOpen: $("auto-summarize-on-watch-open").checked,
        pauseOnWatchOpen: $("pause-on-watch-open").checked,
        debugMode: $("debug-mode").checked,
    };
    await browser.storage.local.set(settings);
    applyDebugMode(settings.debugMode);
    setStatus($("saved-note"), "保存しました", "ok");
    window.setTimeout(() => setStatus($("saved-note"), "", ""), 1600);
}

async function refreshKeyStatus() {
    // APIキーの値そのものは受け取らず、Keychain に存在するかだけを表示する。
    const res = await sendNative({ type: "getStatus" });
    const keychainError = res && res.ok && res.keychainOk === false;
    const label = keychainError
        ? `Keychainエラー（${res.keychainStatus}）`
        : (res && res.ok && res.hasApiKey ? "設定済み" : "未設定");
    setStatus($("key-status"), label,
        res && res.ok && res.hasApiKey ? "ok" : "warn");
    if (res && res.logPath) {
        $("log-path").textContent = `ログパス: ${res.logPath}${res.logFileExists ? "" : "（未生成）"}`;
    }
}

function formatLogs(logs) {
    // コピー後に調査しやすいよう、1イベントを見出し行と整形JSONへ変換する。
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
        const native = res && res.native ? res.native : null;
        const hasKey = native && native.keychainOk === false
            ? `key:error:${native.keychainStatus}`
            : (native && native.hasApiKey ? "key:on" : "key:off");
        $("debug-note").textContent =
            `${DEV_BUILD} / ${res && res.backgroundBuild ? res.backgroundBuild : "bg?"} / ${nativeBuild} / ${hasKey}`;
        $("debug-details").textContent = JSON.stringify({
            route: res && res.route ? res.route : null,
            config: res && res.config ? res.config : null,
            cache: res && res.cache ? res.cache : null,
            inFlightCount: res && typeof res.inFlightCount === "number" ? res.inFlightCount : null,
            jobs: res && res.jobs ? res.jobs : [],
            lastJob: res && res.lastJob ? res.lastJob : null,
        }, null, 2);
    } catch (err) {
        $("debug-note").textContent = `${DEV_BUILD} / diagnostics failed`;
        $("debug-details").textContent = String(err);
    }
}

async function init() {
    // DOM 構築後に一度だけ設定を読み、以後は明示的な保存操作で反映する。
    showVersion();
    await loadSettings();

    $("debug-mode").addEventListener("change", (event) => applyDebugMode(event.target.checked));
    $("save-settings").addEventListener("click", saveSettings);

    $("reset-prompt").addEventListener("click", () => { $("prompt").value = ""; });
    $("reset-detail-prompt").addEventListener("click", () => { $("detail-prompt").value = ""; });

    $("clear-cache").addEventListener("click", async () => {
        const res = await browser.runtime.sendMessage({ type: "clearCache" });
        setStatus($("saved-note"), res && res.ok ? `キャッシュ削除（${res.cleared}件）` : "削除失敗",
            res && res.ok ? "ok" : "warn");
    });

    $("refresh-logs").addEventListener("click", refreshLogs);
    $("copy-logs").addEventListener("click", async (event) => {
        try {
            await navigator.clipboard.writeText($("log-details").textContent || "");
            event.target.textContent = "コピー済み";
        } catch (_) {
            event.target.textContent = "失敗";
        }
        window.setTimeout(() => { event.target.textContent = "コピー"; }, 1200);
    });
    $("clear-logs").addEventListener("click", async () => {
        try {
            const res = await browser.runtime.sendMessage({ type: "clearLogs" });
            $("log-details").textContent = res && res.ok ? "ログはまだありません。" : `log clear failed: ${JSON.stringify(res)}`;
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
            const status = res && typeof res.keychainStatus === "number"
                ? `（Keychain ${res.keychainStatus}）`
                : "";
            setStatus($("key-status"), `保存に失敗しました${status}`, "warn");
        }
    });
    $("delete-key").addEventListener("click", async () => {
        await sendNative({ type: "deleteApiKey" });
        await refreshKeyStatus();
    });
}

init();
