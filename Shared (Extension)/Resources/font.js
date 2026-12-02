// YouYakuTube 文字の表示（すべてのWebページ）
//
// 設定画面で指定したフォントファミリーとフォントサイズを、すべてのWebページの文字へ
// 適用する。Dark Reader（https://github.com/darkreader/darkreader の
// src/generators/text-style.ts）と同じく、アイコン用フォント・コード表示を除外した
// 全要素へ `!important` のスタイルを1枚差し込む方式にする。
//
// このスクリプトはYouTube以外の全ページで動くため、設定の読み込みとスタイルの差し替え
// 以外は行わない。ページの内容を読んだり、外部へ送ったりしない。

"use strict";

(() => {
    if (!globalThis.browser && globalThis.chrome) globalThis.browser = globalThis.chrome;
    if (!globalThis.browser?.storage?.local) return;

    const STYLE_ID = "youyakutube-font-override";
    const KEYS = ["fontOverrideEnabled", "fontOverrideFamily", "fontOverrideSize", "fontOverrideExcludedSites"];
    const MIN_SIZE = 8;
    const MAX_SIZE = 48;
    const GENERIC_FAMILIES = new Set([
        "serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui",
        "ui-serif", "ui-sans-serif", "ui-monospace", "ui-rounded", "math", "emoji",
    ]);

    // Dark Reader の除外一覧（アイコン用フォント、コード、読み上げ対象外の装飾）。
    const EXCLUDED_SELECTORS = [
        "pre", "pre *", "code", "kbd", "samp",
        "[aria-hidden=\"true\"]",
        "[class*=\"fa-\"]", ".fa", ".fab", ".fad", ".fal", ".far", ".fas", ".fass", ".fasr", ".fat",
        ".icofont", "[style*=\"font-\"]",
        "[class*=\"icon\"]", "[class*=\"Icon\"]",
        "[class*=\"symbol\"]", "[class*=\"Symbol\"]",
        ".glyphicon",
        "[class*=\"material-symbol\"]", "[class*=\"material-icon\"]",
        "mu", "[class*=\"mu-\"]",
        ".typcn",
        "[class*=\"vjs-\"]",
    ];

    // 利用者の入力をCSSへ入れるため、フォント名ごとに引用符で囲み、
    // 宣言を抜け出せる文字（; { } < > \ 改行）を含む名前は捨てる。
    function familyCss(value) {
        const names = String(value || "")
            .split(",")
            .map((name) => name.trim().replace(/^["']|["']$/g, "").trim())
            .filter((name) => name && name.length <= 100 && !/[;{}<>\\\n\r"]/.test(name));
        if (!names.length) return "";
        return names
            .map((name) => (GENERIC_FAMILIES.has(name.toLowerCase()) ? name.toLowerCase() : `"${name}"`))
            .join(", ");
    }

    function sizeCss(value) {
        const parsed = Math.round(Number(value));
        return Number.isFinite(parsed) && parsed >= MIN_SIZE && parsed <= MAX_SIZE ? `${parsed}px` : "";
    }

    // 1行1サイト。`example.com` はそのサブドメインにも一致する。
    function siteExcluded(list, hostname) {
        const host = String(hostname || "").toLowerCase();
        return String(list || "")
            .split(/[\s,]+/)
            .map((entry) => entry.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^\*\./, ""))
            .filter(Boolean)
            .some((site) => host === site || host.endsWith(`.${site}`));
    }

    function buildCss(settings) {
        if (!settings.fontOverrideEnabled || siteExcluded(settings.fontOverrideExcludedSites, location.hostname)) {
            return "";
        }
        const family = familyCss(settings.fontOverrideFamily);
        const size = sizeCss(settings.fontOverrideSize);
        if (!family && !size) return "";
        const declarations = [
            family ? `font-family: ${family} !important;` : "",
            size ? `font-size: ${size} !important;` : "",
        ].filter(Boolean).join(" ");
        return `*:not(${EXCLUDED_SELECTORS.join(", ")}) { ${declarations} }`;
    }

    function apply(settings) {
        const css = buildCss(settings);
        let style = document.getElementById(STYLE_ID);
        if (!css) {
            style?.remove();
            return;
        }
        if (!style) {
            style = document.createElement("style");
            style.id = STYLE_ID;
        }
        if (style.textContent !== css) style.textContent = css;
        // document_start では head が無い。html直下の末尾に置き、ページ側の
        // スタイルより後に読ませる（!important 同士で詳細度が同じなら後勝ち）。
        const root = document.documentElement;
        if (root && root.lastElementChild !== style) root.appendChild(style);
    }

    let current = {};
    function load() {
        browser.storage.local.get(KEYS).then((settings) => {
            current = settings || {};
            apply(current);
        }).catch(() => {});
    }

    browser.storage.onChanged?.addListener((changes, area) => {
        if (area !== "local" || !KEYS.some((key) => key in changes)) return;
        for (const key of KEYS) if (key in changes) current[key] = changes[key].newValue;
        apply(current);
    });

    // body が後から追加されるため、読み込み完了時に html の末尾へ置き直す。
    document.addEventListener("DOMContentLoaded", () => apply(current), { once: true });
    load();

    // 単体試験用。ページには公開しない（content script の独立した実行環境に置く）。
    globalThis.__youyakuFontOverride = { familyCss, sizeCss, siteExcluded, buildCss };
})();
