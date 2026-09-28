# YouYakuTube iOS Simulator Runbook

最終更新: 2026-07-17

## 目的

Apple Developer Program 加入前に、iOS Simulator で次を反復確認する。

- iOS App と Safari Web Extension の build・install・launch
- Safari での機能拡張有効化と `youtube.com` 権限
- iPhone／iPad の mobile・desktop YouTube DOM
- content → background → native のメッセージ往復
- Keychain、Gemini、要約パネルの一次確認

Apple 公式資料では、Safari Web Extension は iOS Simulator で加入前にテストできる一方、実機テストには Apple Developer Program のメンバー資格が必要とされている。

SimulatorビルドでもKeychainを使うため、署名は無効化せず、Xcodeの `Sign to Run Locally` によるローカルad-hoc署名を使用する。Safari Extensionには `keychain-access-groups` entitlementが必要である。

## 1. 利用可能な Simulator を確認する

```bash
xcrun simctl list runtimes
xcrun simctl list devices available
```

2026-07-17 時点の開発 Mac には iOS 17.2、18.2、18.6、26.0、26.2、26.5 の runtime がある。Deployment Target は iOS 15.0 だが、iOS 15 Simulator runtime はないため、iOS 15 はコンパイル互換性まで、実行確認は利用可能な最古の iOS 17.2 以降で行う。

## 2. build・install・launch

利用可能な iPhone Simulator を自動選択する。

```bash
scripts/ios-simulator.sh all
```

特定の Simulator を使う場合:

```bash
scripts/ios-simulator.sh all YOUR_SIMULATOR_UDID
```

個別実行:

```bash
scripts/ios-simulator.sh build
scripts/ios-simulator.sh install
scripts/ios-simulator.sh launch
```

成果物の既定パスは一時ディレクトリ内の `YouYakuTube-iOS-DerivedData/Build/Products/Debug-iphonesimulator/YouYakuTube.app` である。変更する場合は `DERIVED_DATA_PATH` を指定する。

## 3. Safari Extension を有効にする

Simulator の Safari で次を実行する。

1. Safari を開く。
2. More（`…`）を開く。
3. `Extensions` を選ぶ。
4. `YouYakuTube` を有効にする。
5. `youtube.com` の Web サイトアクセスを `Allow` にする。

設定アプリから行う場合は、OS バージョンに応じて `Settings > Safari > Extensions` または `Settings > Apps > Safari > Extensions` を開く。

## 4. Web Inspector

Mac の Safari で `Develop` メニューを有効にする。

1. `Safari > Settings > Advanced`
2. `Show features for web developers` をオンにする。
3. Simulator Safari で対象 YouTube ページを開く。
4. Mac Safari の `Develop` から Simulator と対象タブを選ぶ。
5. `Sources` の `Extension Scripts` から `content.js` を選ぶ。
6. 実行コンテキストを YouYakuTube の content script に切り替える。

確認対象:

- `location.href`、`location.hostname`、`navigator.userAgent`
- mobile／desktop 表示のルート要素
- 文字起こしボタンとパネル
- 字幕行要素と行数
- `window.scrollY`
- `visualViewport`
- Console の YouYakuTube エラー
- `summary-panel-geometry` の `visualViewport` と `panel.bottom`
- `panel.bottom <= visualViewport.offsetTop + visualViewport.height` を満たすこと
- 最下端で `body.remainingScroll` が `0` になること
- 本文を最下端までスクロールし、結語の末尾と下余白がSafari下部ツールバーより上に表示されること

## 5. mobile DOM probe

Safari ツールバーの YouYakuTube ポップアップで `デバッグモード` をオンにしてから `m.youtube.com/watch?...` を開く。

現行コードは mobile DOM を要約経路へ接続せず、次の安全な診断だけを `mobile-page-probe` として記録する。

- hostname、pathname、video ID
- User-Agent、言語、viewport
- video 要素の有無
- mobile／transcript 関連 selector の件数
- 文字起こし／字幕に関係するボタンラベル
- transcript panel の構造情報

字幕本文、Cookie、API キー、アカウント情報は記録しない。ポップアップのログコピー機能で診断 JSON を回収する。

## 6. Simulator マトリクス

| 優先度 | 構成 | 目的 |
|---|---|---|
| P0 | iPhone 17 Pro / iOS 26.5 | 現行 Safari、Web Inspector、mobile DOM |
| P0 | iPad / iOS 26.5 | desktop 表示、画面幅、パネル |
| P1 | iPhone SE / iOS 17.2 | 利用可能な最古 runtime、小型画面 |
| P1 | iPad / iOS 17.2 | 古い Safari Web Extension 挙動 |
| P2 | iPhone / iOS 18.6 | 中間世代の回帰 |

## 7. Simulator で確定できない事項

- 実機固有のメモリ圧迫と extension process の終了
- モバイル回線、Wi-Fi 切替、機内モードの実挙動
- 端末ロック・解除と長時間バックグラウンド
- YouTube アプリへのユニバーサルリンク遷移
- 実機の動画再生、自動再生、全画面表示
- TestFlight、App Store 配布、実際の署名・provisioning

これらは Simulator Gate 通過後に Apple Developer Program へ加入し、実機 Gate で確認する。

## 8. 公式資料

- [Apple: Running your Safari web extension](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension)
- [Apple: Troubleshooting your Safari web extension](https://developer.apple.com/documentation/safariservices/troubleshooting-your-safari-web-extension)
- [Apple: Distributing your Safari web extension](https://developer.apple.com/documentation/safariservices/distributing-your-safari-web-extension)
- [Apple: Messaging between the app and JavaScript](https://developer.apple.com/documentation/safariservices/messaging-between-the-app-and-javascript-in-a-safari-web-extension)
- [Apple: Safari 26 Release Notes](https://developer.apple.com/documentation/safari-release-notes/safari-26-release-notes)
