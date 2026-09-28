// YouYakuTube のコンテナアプリ画面。
// Safari 機能拡張の有効状態を表示し、macOS では設定画面を開く導線を提供する。

import WebKit

#if os(iOS)
import UIKit
typealias PlatformViewController = UIViewController
#elseif os(macOS)
import Cocoa
import SafariServices
typealias PlatformViewController = NSViewController
#endif

private let extensionBundleIdentifier = "com.ikotera.YouYakuTube.Extension"

class ViewController: PlatformViewController, WKNavigationDelegate, WKScriptMessageHandler {

    @IBOutlet var webView: WKWebView!

    override func viewDidLoad() {
        super.viewDidLoad()

        webView.navigationDelegate = self

#if os(iOS)
        // 説明画面は1画面に収まるため、WKWebView 自体のスクロールを止める。
        webView.scrollView.isScrollEnabled = false
#endif

        // Script.js から「Safari の機能拡張設定を開く」要求を受け取る。
        webView.configuration.userContentController.add(self, name: "controller")

        guard let pageURL = Bundle.main.url(forResource: "Main", withExtension: "html"),
              let resourceURL = Bundle.main.resourceURL else {
            return
        }
        webView.loadFileURL(pageURL, allowingReadAccessTo: resourceURL)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
#if os(iOS)
        webView.evaluateJavaScript("show('ios')")
#elseif os(macOS)
        webView.evaluateJavaScript("show('mac')")

        // Safari が返す実際の有効状態を HTML 側へ渡して、案内文を切り替える。
        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier) { state, error in
            guard let state, error == nil else { return }

            DispatchQueue.main.async {
                if #available(macOS 13, *) {
                    webView.evaluateJavaScript("show('mac', \(state.isEnabled), true)")
                } else {
                    webView.evaluateJavaScript("show('mac', \(state.isEnabled), false)")
                }
            }
        }
#endif
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
#if os(macOS)
        guard message.body as? String == "open-preferences" else { return }

        // 設定画面を表示した後は、案内専用のコンテナアプリを終了する。
        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { error in
            guard error == nil else { return }

            DispatchQueue.main.async {
                NSApp.terminate(self)
            }
        }
#endif
    }
}
