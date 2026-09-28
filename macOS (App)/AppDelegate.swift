// macOS コンテナアプリの終了条件を定義する。

import Cocoa

@main
class AppDelegate: NSObject, NSApplicationDelegate {

    // 案内ウインドウを閉じたら、バックグラウンドに残さずアプリも終了する。
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

}
