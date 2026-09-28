// Swift から渡されたプラットフォームと有効状態を CSS クラスへ変換する。
// 文言は macOS 13 以降の「設定」と、それ以前の「環境設定」で切り替える。
function show(platform, enabled, useSettingsInsteadOfPreferences) {
    document.body.classList.add(`platform-${platform}`);

    if (useSettingsInsteadOfPreferences) {
        document.getElementsByClassName('platform-mac state-on')[0].innerText = "YouYakuTube の機能拡張は現在オンです。Safari の「機能拡張」設定でオフにできます。";
        document.getElementsByClassName('platform-mac state-off')[0].innerText = "YouYakuTube の機能拡張は現在オフです。Safari の「機能拡張」設定でオンにできます。";
        document.getElementsByClassName('platform-mac state-unknown')[0].innerText = "YouYakuTube の機能拡張は Safari の「機能拡張」設定から有効にできます。";
        document.getElementsByClassName('platform-mac open-preferences')[0].innerText = "終了して Safari の機能拡張設定を開く…";
    }

    if (typeof enabled === "boolean") {
        document.body.classList.toggle(`state-on`, enabled);
        document.body.classList.toggle(`state-off`, !enabled);
    } else {
        document.body.classList.remove(`state-on`);
        document.body.classList.remove(`state-off`);
    }
}

function openPreferences() {
    // WKScriptMessageHandler を介してネイティブの Safari 設定 API を呼ぶ。
    webkit.messageHandlers.controller.postMessage("open-preferences");
}

document.querySelector("button.open-preferences").addEventListener("click", openPreferences);
