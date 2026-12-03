// YouYakuTube popup（設定 UI）
// API キーはネイティブ（Keychain）へ、非機密設定は storage.local へ保存する。

"use strict";

// ChromeでもSafariと同じ`browser.*`表記を使えるようにする。
if (!globalThis.browser && globalThis.chrome) globalThis.browser = globalThis.chrome;

const DEV_BUILD = "popup-20261202-claude-provider";
const CHROME_NATIVE_HOST = "com.youyakutube.companion";
const FALLBACK_DEFAULT_PROMPT = [
    "あなたは動画要約アシスタントです。YouTube の字幕テキストを唯一の内容根拠として、日本語で具体的に要約してください。",
    "動画全体の主要な概念、論点、根拠、具体例、因果関係を、重複を避けながら幅広く収録してください。",
    "重要ポイントは短い断片ではなく、その項目だけでも背景、意味、つながりが理解できる説明文にしてください。",
    "各重要ポイントには、その内容を説明している字幕内の代表的な時刻を必ず付けてください。",
    "視聴すべき箇所は重要ポイントへ統合し、独立したセクションにしないでください。",
    "結語は、動画タイトルが示す問いまたはテーマに対する動画の答えを、日本語の1文だけで直接記述してください。",
].join("\n");
const DEFAULTS = {
    aiProvider: "gemini",
    aiModel: "gemini-3.5-flash-lite",
    claudeThinking: "default",
    effortByModel: {},
    customPrompt: "",
    compressionRatio: 5,
    cacheEnabled: true,
    autoSummarizeOnWatchOpen: true,
    pauseOnWatchOpen: true,
    debugMode: false,
    defaultPlaybackSpeed: 1,
    wheelPlaybackControls: true,
    playbackWheelSensitivity: 1,
    volumeWheelSensitivity: 2,
    splitPlayerView: true,
    fontOverrideEnabled: false,
    fontOverrideFamily: "",
    fontOverrideSize: 0,
    fontOverrideTextStroke: 0,
    fontOverrideExcludedSites: "",
};

const $ = (id) => document.getElementById(id);
let debugDataLoaded = false;
// ネイティブ側が応答しない間も、プロバイダー切替で既定モデルへ入れ替えられるようにする。
// 接続後はネイティブの`listProviders`応答で置き換える。
let providerDescriptors = [
    { id: "gemini", displayName: "Google Gemini", defaultModel: "gemini-3.5-flash-lite", credentialLabel: "Gemini APIキー" },
    { id: "claude", displayName: "Anthropic Claude", defaultModel: "claude-haiku-5-5", credentialLabel: "Claude APIキー" },
];
let modelRequestSerial = 0;
// プロバイダーを切り替えても、それぞれで最後に保存したモデルを復元する。
let modelByProvider = {};
// "<provider>:<model>" ごとのエフォートと、モデル一覧で分かった各モデルの選べる段階。
let effortByModel = {};
let effortLevelsByModel = {};
const FALLBACK_EFFORT_LEVELS = {
    claude: ["low", "medium", "high", "xhigh", "max"],
    gemini: ["minimal", "low", "medium", "high"],
};
const EFFORT_LABELS = { minimal: "最小（minimal）", low: "低（low）", medium: "中（medium）", high: "高（high）", xhigh: "より高（xhigh）", max: "最大（max）" };

function effortKey() {
    return `${$("provider").value || DEFAULTS.aiProvider}:${$("model").value || DEFAULTS.aiModel}`;
}

// 選択中のモデルが受け付ける段階だけを並べる。一覧を照会できていないモデルは、
// プロバイダーの全段階を出す（受け付けない段階はネイティブ側で外して送る）。
function updateEffortOptions() {
    const provider = $("provider").value || DEFAULTS.aiProvider;
    const model = $("model").value;
    const levels = effortLevelsByModel[`${provider}:${model}`] ?? FALLBACK_EFFORT_LEVELS[provider] ?? [];
    const select = $("model-effort");
    select.replaceChildren(new Option("既定（モデルに任せる）", ""),
        ...levels.map((level) => new Option(EFFORT_LABELS[level] || level, level)));
    const saved = effortByModel[effortKey()];
    select.value = levels.includes(saved) ? saved : "";
    select.disabled = !levels.length;
}
let promptDefaults = {
    defaultPrompt: FALLBACK_DEFAULT_PROMPT,
    defaultCompressionRatio: 5,
    minimumCompressionRatio: 2,
    maximumCompressionRatio: 100,
};

// 状態表示の色と文言を同時に更新し、成功・注意の表現を各処理で統一する。
function setStatus(el, text, kind) {
    if (!el) return;
    el.textContent = text;
    el.className = "status" + (kind ? " " + kind : "");
}

async function sendNative(message, timeoutMs = 5000) {
    try {
        const extensionUrl = typeof browser.runtime.getURL === "function"
            ? browser.runtime.getURL("")
            : "";
        const request = extensionUrl.startsWith("chrome-extension://")
            ? browser.runtime.sendNativeMessage(CHROME_NATIVE_HOST, message)
            : browser.runtime.sendNativeMessage(message);
        // Companion未導入・停止時にも設定画面のボタンを操作できるよう、
        // 状態確認だけで初期化全体を永久に止めない。
        return await Promise.race([
            request,
            new Promise((resolve) => window.setTimeout(
                () => resolve({ ok: false, error: "Local Companionの応答がありません" }),
                timeoutMs,
            )),
        ]);
    } catch (err) {
        return { ok: false, error: String(err) };
    }
}

function showVersion() {
    const manifest = browser.runtime.getManifest();
    $("version-note").textContent = `v${manifest.version}`;
}

// Companionが返す能力一覧から選択肢を作る。接続前・旧Safari版では既定の
// Gemini項目を残すため、設定画面そのものが使えなくなることはない。
async function loadProviders() {
    const response = await sendNative({ type: "listProviders" });
    if (!response || !response.ok || !Array.isArray(response.providers) || !response.providers.length) return;
    providerDescriptors = response.providers;
    const select = $("provider");
    const previous = select.value;
    select.replaceChildren(...providerDescriptors.map((provider) => {
        const option = document.createElement("option");
        option.value = provider.id;
        option.textContent = provider.displayName || provider.id;
        return option;
    }));
    if ([...select.options].some((option) => option.value === previous)) select.value = previous;
}

function updateProviderFields() {
    // 思考の設定はClaudeにだけ効くため、他のプロバイダーでは隠す。
    $("claude-options").hidden = $("provider").value !== "claude";
    const provider = providerDescriptors.find((item) => item.id === $("provider").value);
    if (!provider) return;
    $("api-key").placeholder = provider.credentialLabel || "APIキー";
    if (!$("model").value.trim()) showUnverifiedModel(provider.defaultModel || DEFAULTS.aiModel);
}

// API照会に失敗しても保存済み設定は表示する。未確認の候補を「利用可能」
// と呼ばず、一覧取得後に正式な選択肢へ入れ替える。
function showUnverifiedModel(model) {
    const select = $("model");
    const option = document.createElement("option");
    option.value = model;
    option.textContent = `${model}（未照会）`;
    select.replaceChildren(option);
    select.value = model;
}

async function loadModels() {
    const serial = ++modelRequestSerial;
    const provider = $("provider").value || DEFAULTS.aiProvider;
    const previous = $("model").value || DEFAULTS.aiModel;
    $("refresh-models").disabled = true;
    setStatus($("model-status"), "保存済みAPIキーでモデル一覧を取得中…", "");
    const response = await sendNative({ type: "listModels", provider }, 20000);
    if (serial !== modelRequestSerial) return;
    $("refresh-models").disabled = false;
    if (!response || !response.ok || !Array.isArray(response.models)) {
        const missingKey = response && response.errorKind === "no-api-key";
        setStatus($("model-status"), missingKey
            ? "APIキーを保存するとモデル一覧を取得できます。"
            : `モデル一覧を確認できません。現在の設定は未照会です。${response && response.error ? response.error : ""}`, "warn");
        return;
    }
    // モデル名の接頭辞はプロバイダーごとに異なる（gemini-／claude-）。
    // 絞り込みはネイティブ側で済ませ、ここではURLへ入れても安全な文字かだけを確かめる。
    const models = response.models.filter((model) => model &&
        typeof model.id === "string" && /^[A-Za-z0-9._-]+$/.test(model.id));
    if (!models.length) {
        setStatus($("model-status"), "要約用モデルが一覧にありません。APIキーの権限を確認してください。", "warn");
        return;
    }
    for (const model of models) {
        effortLevelsByModel[`${provider}:${model.id}`] = Array.isArray(model.effortLevels)
            ? model.effortLevels.filter((level) => typeof level === "string") : [];
    }
    const select = $("model");
    select.replaceChildren(...models.map((model) => {
        const option = document.createElement("option");
        option.value = model.id;
        option.textContent = model.displayName && model.displayName !== model.id
            ? `${model.displayName}（${model.id}）` : model.id;
        return option;
    }));
    const providerDefault = providerDescriptors.find((item) => item.id === provider)?.defaultModel;
    const ids = models.map((model) => model.id);
    select.value = ids.includes(previous) ? previous
        : ids.includes(providerDefault) ? providerDefault
        : ids.includes(DEFAULTS.aiModel) ? DEFAULTS.aiModel : ids[0];
    setStatus($("model-status"), ids.includes(previous)
        ? `${models.length}件の要約用モデルを確認しました。`
        : `保存済みモデルは一覧にありません。${select.value}を選択しました。設定を保存してください。`,
    ids.includes(previous) ? "ok" : "warn");
    updateEffortOptions();
}

function applyDebugMode(enabled) {
    document.body.classList.toggle("debug-mode", !!enabled);
    // ログと診断情報は取得コストがあるため、デバッグ表示を初めて開いた時だけ読む。
    // API認証情報の状態は通常画面に表示するため、initとプロバイダー変更時に別途読む。
    if (enabled && !debugDataLoaded) {
        debugDataLoaded = true;
        Promise.all([refreshDebugStatus(), refreshLogs()]);
    }
}

async function loadSettings() {
    try {
        const response = await browser.runtime.sendMessage({ type: "getSettingsDefaults" });
        if (response && response.ok) promptDefaults = { ...promptDefaults, ...response };
    } catch (_) {
        // background 再起動中でも設定画面を使えるよう、同内容のフォールバックを使う。
    }
    // 非機密設定は WebExtension 共通の storage.local へ保存する。
    const stored = await browser.storage.local.get([...Object.keys(DEFAULTS), "geminiModel", "aiModelByProvider"]);
    const cfg = { ...DEFAULTS, ...stored };
    if (!stored.aiModel && stored.geminiModel) cfg.aiModel = stored.geminiModel;
    const migrateOldDefault = cfg.aiModel === "gemini-3.1-flash-lite";
    if (migrateOldDefault) cfg.aiModel = DEFAULTS.aiModel;
    if (!stored.aiModel || stored.geminiModel || migrateOldDefault) {
        // backgroundが停止中でもpopup単独でv1設定を一度だけ移行できるようにする。
        await browser.storage.local.set({ aiProvider: cfg.aiProvider, aiModel: cfg.aiModel });
        if (stored.geminiModel) await browser.storage.local.remove("geminiModel");
    }
    modelByProvider = stored.aiModelByProvider && typeof stored.aiModelByProvider === "object"
        ? { ...stored.aiModelByProvider } : {};
    if (!modelByProvider[cfg.aiProvider]) modelByProvider[cfg.aiProvider] = cfg.aiModel;
    $("provider").value = cfg.aiProvider;
    showUnverifiedModel(cfg.aiModel);
    $("claude-thinking").value = cfg.claudeThinking === "off" ? "off" : "default";
    effortByModel = cfg.effortByModel && typeof cfg.effortByModel === "object" ? { ...cfg.effortByModel } : {};
    updateEffortOptions();
    $("prompt").value = cfg.customPrompt && cfg.customPrompt.trim()
        ? cfg.customPrompt
        : promptDefaults.defaultPrompt;
    $("compression-ratio").min = String(promptDefaults.minimumCompressionRatio);
    $("compression-ratio").max = String(promptDefaults.maximumCompressionRatio);
    $("compression-ratio").value = String(cfg.compressionRatio || promptDefaults.defaultCompressionRatio);
    $("compression-ratio").value = String(normalizedCompressionRatio());
    updateCompressionHelp();
    $("cache-enabled").checked = cfg.cacheEnabled;
    $("auto-summarize-on-watch-open").checked = cfg.autoSummarizeOnWatchOpen;
    $("pause-on-watch-open").checked = cfg.pauseOnWatchOpen;
    $("debug-mode").checked = cfg.debugMode;
    $("default-playback-speed").value = String(normalizedPlaybackSpeed(cfg.defaultPlaybackSpeed));
    $("wheel-playback-controls").checked = cfg.wheelPlaybackControls;
    $("playback-wheel-sensitivity").value = String(normalizedWheelSensitivity(cfg.playbackWheelSensitivity, 1));
    $("volume-wheel-sensitivity").value = String(normalizedWheelSensitivity(cfg.volumeWheelSensitivity, 2));
    $("split-player-view").checked = cfg.splitPlayerView;
    $("font-override-enabled").checked = !!cfg.fontOverrideEnabled;
    $("font-override-family").value = cfg.fontOverrideFamily || "";
    $("font-override-size").value = String(normalizedFontSize(cfg.fontOverrideSize));
    $("font-override-excluded").value = cfg.fontOverrideExcludedSites || "";
    $("font-override-stroke").value = String(normalizedTextStroke(cfg.fontOverrideTextStroke));
    updateFontPreview();
    // 廃止した詳細要約用設定は、新しい圧縮率方式で誤用しないよう削除する。
    await browser.storage.local.remove("customDetailPrompt");
    applyDebugMode(cfg.debugMode);
}

// 動画ページと同じ0.1倍単位へ正規化し、空欄・不正値は等速に戻す。
function normalizedPlaybackSpeed(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0
        ? Math.round(Math.min(4, Math.max(0.1, parsed)) * 10) / 10 : 1;
}

function normalizedWheelSensitivity(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed)
        ? Math.round(Math.min(4, Math.max(0.25, parsed)) * 4) / 4
        : fallback;
}

// 0は「変更しない」。それ以外はページ側の表示が崩れにくい8〜48pxへ収める。
function normalizedFontSize(value) {
    const parsed = Math.round(Number(value));
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;
    return Math.min(48, Math.max(8, parsed));
}

// Dark Reader と同じ 0〜1px、0.1刻み。
function normalizedTextStroke(value) {
    const parsed = Math.round(Number(value) * 10) / 10;
    return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 0;
}

// 入力中のフォント・サイズ・輪郭で見本を描画する。実際のページへの適用はfont.jsが行う。
function updateFontPreview() {
    const preview = $("font-override-preview");
    preview.style.fontFamily = $("font-override-family").value.replace(/[;{}<>\\]/g, "") || "";
    const size = normalizedFontSize($("font-override-size").value);
    preview.style.fontSize = size ? `${size}px` : "";
    const stroke = normalizedTextStroke($("font-override-stroke").value);
    $("font-override-stroke-value").textContent = String(stroke);
    preview.style.webkitTextStroke = stroke ? `${stroke}px` : "";
}

// Safariのページで表示できる、拡張に同梱するフォント（font.jsのBUNDLED_FONTSと同じ）。
const BUNDLED_FONT_FAMILIES = new Set(["fot-budo std", "fot-budo std w8", "fot-budo std w12", "fot-budo std w15"]);

// インストール済みフォントの一覧を作る。Chrome・EdgeはfontSettings、Safariはネイティブ処理から受け取る。
// Safariのページは利用者がインストールしたフォントを使えないため、同梱していないものは印を付ける。
async function loadInstalledFonts() {
    let fonts = [];
    let safari = false;
    if (browser.fontSettings?.getFontList) {
        fonts = await new Promise((resolve) => browser.fontSettings.getFontList((list) =>
            resolve((list || []).map((font) => ({ family: font.fontId || font.displayName, userInstalled: false })))));
    } else {
        safari = true;
        const response = await sendNative({ type: "listFonts" }, 8000);
        if (response && response.ok && Array.isArray(response.fonts)) {
            fonts = response.fonts.filter((font) => font && typeof font.family === "string" && font.family);
        }
    }
    const picker = $("font-family-picker");
    if (!fonts.length) {
        picker.replaceChildren(new Option("一覧を取得できません（フォント名を直接入力してください）", ""));
        return;
    }
    const options = [new Option(`選んでください（${fonts.length}件）`, "")];
    let unavailable = 0;
    for (const font of fonts) {
        const blocked = safari && font.userInstalled && !BUNDLED_FONT_FAMILIES.has(font.family.toLowerCase());
        if (blocked) unavailable++;
        const option = new Option(blocked ? `${font.family}（Safariのページでは表示不可）` : font.family, font.family);
        option.style.fontFamily = `"${font.family.replace(/"/g, "")}"`;
        options.push(option);
    }
    picker.replaceChildren(...options);
    setStatus($("font-list-status"), safari && unavailable
        ? `Safariは、利用者が追加インストールしたフォントをWebページで使えません（${unavailable}件）。FOT-Budo Stdは拡張に同梱しているため使えます。`
        : "", "");
}

function normalizedCompressionRatio() {
    const min = Number(promptDefaults.minimumCompressionRatio) || 2;
    const max = Number(promptDefaults.maximumCompressionRatio) || 100;
    const value = Number($("compression-ratio").value);
    if (!Number.isFinite(value)) return promptDefaults.defaultCompressionRatio;
    // number input の矢印操作と保存値を1倍刻みへ統一する。
    return Math.round(Math.min(max, Math.max(min, value)));
}

function updateCompressionHelp() {
    const ratio = normalizedCompressionRatio();
    const percent = 100 / ratio;
    const percentLabel = percent >= 10 ? percent.toFixed(0) : percent.toFixed(1);
    $("compression-help").textContent =
        `${ratio}倍は、要約本文を字幕本文の約 ${percentLabel}%（1/${ratio}）にする目標です。`;
}

async function saveSettings() {
    const provider = $("provider").value || DEFAULTS.aiProvider;
    const model = $("model").value.trim() || DEFAULTS.aiModel;
    const compressionRatio = normalizedCompressionRatio();
    $("compression-ratio").value = String(compressionRatio);
    const defaultPlaybackSpeed = normalizedPlaybackSpeed($("default-playback-speed").value);
    $("default-playback-speed").value = String(defaultPlaybackSpeed);
    const playbackWheelSensitivity = normalizedWheelSensitivity($("playback-wheel-sensitivity").value, 1);
    const volumeWheelSensitivity = normalizedWheelSensitivity($("volume-wheel-sensitivity").value, 2);
    $("playback-wheel-sensitivity").value = String(playbackWheelSensitivity);
    $("volume-wheel-sensitivity").value = String(volumeWheelSensitivity);
    modelByProvider[provider] = model;
    const settings = {
        aiProvider: provider,
        aiModel: model,
        aiModelByProvider: { ...modelByProvider },
        claudeThinking: $("claude-thinking").value === "off" ? "off" : "default",
        effortByModel: { ...effortByModel },
        customPrompt: $("prompt").value.trim() || promptDefaults.defaultPrompt,
        compressionRatio,
        cacheEnabled: $("cache-enabled").checked,
        autoSummarizeOnWatchOpen: $("auto-summarize-on-watch-open").checked,
        pauseOnWatchOpen: $("pause-on-watch-open").checked,
        debugMode: $("debug-mode").checked,
        defaultPlaybackSpeed,
        wheelPlaybackControls: $("wheel-playback-controls").checked,
        playbackWheelSensitivity,
        volumeWheelSensitivity,
        splitPlayerView: $("split-player-view").checked,
        fontOverrideEnabled: $("font-override-enabled").checked,
        fontOverrideFamily: $("font-override-family").value.trim().slice(0, 300),
        fontOverrideSize: normalizedFontSize($("font-override-size").value),
        fontOverrideTextStroke: normalizedTextStroke($("font-override-stroke").value),
        fontOverrideExcludedSites: $("font-override-excluded").value.trim().slice(0, 2000),
    };
    $("font-override-size").value = String(settings.fontOverrideSize);
    await browser.storage.local.set(settings);
    applyDebugMode(settings.debugMode);
    setStatus($("saved-note"), "保存しました", "ok");
    window.setTimeout(() => setStatus($("saved-note"), "", ""), 1600);
}

async function refreshKeyStatus() {
    // APIキーの値そのものは受け取らず、Keychain に存在するかだけを表示する。
    const provider = $("provider").value || DEFAULTS.aiProvider;
    const res = await sendNative({ type: "getStatus", provider });
    if (!res || !res.ok) {
        setStatus($("key-status"), "状態を確認できません", "warn");
        return;
    }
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
    await loadProviders();
    await loadSettings();
    updateProviderFields();
    void refreshKeyStatus();
    void loadModels();

    $("debug-mode").addEventListener("change", (event) => applyDebugMode(event.target.checked));
    $("provider").addEventListener("change", async () => {
        const providerId = $("provider").value;
        const provider = providerDescriptors.find((item) => item.id === providerId);
        const remembered = modelByProvider[providerId];
        if (remembered || provider) showUnverifiedModel(remembered || provider.defaultModel || DEFAULTS.aiModel);
        updateProviderFields();
        updateEffortOptions();
        void refreshKeyStatus();
        void loadModels();
    });
    $("refresh-models").addEventListener("click", loadModels);
    $("model").addEventListener("change", updateEffortOptions);
    $("model-effort").addEventListener("change", (event) => {
        if (event.target.value) effortByModel[effortKey()] = event.target.value;
        else delete effortByModel[effortKey()];
    });
    $("save-settings").addEventListener("click", saveSettings);

    $("reset-prompt").addEventListener("click", () => { $("prompt").value = promptDefaults.defaultPrompt; });
    $("compression-ratio").addEventListener("input", updateCompressionHelp);
    $("font-override-family").addEventListener("input", updateFontPreview);
    $("font-override-size").addEventListener("input", updateFontPreview);
    $("font-override-stroke").addEventListener("input", updateFontPreview);
    $("font-family-picker").addEventListener("change", (event) => {
        if (!event.target.value) return;
        $("font-override-family").value = event.target.value;
        updateFontPreview();
    });
    void loadInstalledFonts();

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
        const provider = $("provider").value || DEFAULTS.aiProvider;
        const res = await sendNative({ type: "setCredential", provider, apiKey: key });
        if (res && res.ok) {
            $("api-key").value = "";
            setStatus($("key-status"), "保存しました", "ok");
            void loadModels();
        } else {
            const status = res && typeof res.keychainStatus === "number"
                ? `（Keychain ${res.keychainStatus}）`
                : "";
            setStatus($("key-status"), `保存に失敗しました${status}`, "warn");
        }
    });
    $("delete-key").addEventListener("click", async () => {
        const provider = $("provider").value || DEFAULTS.aiProvider;
        await sendNative({ type: "deleteCredential", provider });
        await refreshKeyStatus();
        modelRequestSerial++;
        showUnverifiedModel($("model").value || DEFAULTS.aiModel);
        setStatus($("model-status"), "APIキーを保存するとモデル一覧を取得できます。", "warn");
    });
}

init();
