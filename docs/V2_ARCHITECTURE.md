# YouYakuTube 2.0.0 ローカルファースト設計

最終更新: 2026-09-12（v2.0.4 / build 7）

## 1. 目的と非目的

YouYakuTube 2.0.0は、macOS Safari、iPhone／iPad Safari、macOS Chrome、Windows Chromeを共通コードで保守し、運営者がクラウド費用やユーザーデータを抱えないフリーウェアとして配布する。

「ローカルファースト」は、YouYakuTube独自のクラウドを経由しないことを意味する。Geminiなどの外部AI APIを選択した場合、字幕とプロンプトはユーザー端末からそのAPI事業者へHTTPSで直接送られる。AI推論まで端末内で行う完全オフライン機能は2.0.0初期版の対象外とする。

## 2. 設計原則

1. YouTubeのDOM操作と要約表示は共通WebExtensionに置く。
2. APIキーをWebページ、`browser.storage.local`、ログへ保存しない。
3. Chromeではlocalhostサーバーを立てず、Native MessagingでRust実行ファイルを必要時だけ起動する。
4. Apple版ではSafariのネイティブ拡張から端末内処理を呼ぶ。
5. 要約要求はプロバイダー共通型へ変換し、API固有のURL・JSON・エラー解釈を個別crateへ隔離する。
6. 字幕取得経路はv1.0.2で安定した公式文字起こしDOM方式を維持する。
7. Manifest Version 3のService Workerが停止しても復旧できるよう、将来は処理中ジョブをローカル永続化する。

## 3. 構成

```mermaid
flowchart LR
    A["YouTube DOM"] --> B["共通 content.js"]
    B --> C["共通 background.js"]
    C --> D{"プラットフォーム"}
    D -->|"Safari"| E["Safari Native Extension"]
    D -->|"Chrome"| F["Rust Native Messaging Host"]
    E --> G["OS秘密情報保管庫"]
    F --> G
    E --> H["Provider Adapter"]
    F --> H
    H --> I["Gemini"]
    H -.-> J["将来の別API"]
```

### WebExtension

- `content.js`: YouTube字幕DOM、画面UI、再生操作を担当する。
- `background.js`: キャッシュ、重複排除、プロンプト構築、ネイティブ接続を担当する。
- `popup.js`: `aiProvider`と`aiModel`を保存し、Companionの`listProviders`応答から選択肢を構成する。
- SafariとChromeのNative Messaging引数差は`sendNative`関数だけで吸収する。

### Rustワークスペース

| crate | 責務 |
|---|---|
| `youyaku-core` | 要約要求・応答、統一エラー、`AiProvider` trait、登録表 |
| `youyaku-protocol` | WebExtensionとのJSON要求とプロトコル版 |
| `youyaku-provider-gemini` | Gemini REST API、JSON解析、HTTPエラー分類 |
| `youyaku-secrets` | Keychain／Credential Managerの共通抽象化 |
| `youyaku-companion` | Chrome Native Messagingのフレーム処理と要求振り分け |

別APIを追加するときは、`AiProvider` traitを実装するcrateを追加して`ProviderRegistry`へ登録する。WebExtensionの要約経路やNative Messagingフレームは変更しない。

## 4. Native Messagingプロトコル

プロトコル第1版は次の要求を持つ。

| `type` | 用途 |
|---|---|
| `ping` | Companionの起動とプロトコル版を確認 |
| `listProviders` | 利用可能なプロバイダー、既定モデル、認証情報ラベルを取得 |
| `listModels` | 保存済み認証情報で現在参照できる要約用モデルを取得 |
| `getStatus` | 選択プロバイダーの認証情報の有無を取得 |
| `setCredential` | 認証情報をOS保管庫へ保存 |
| `deleteCredential` | 認証情報をOS保管庫から削除 |
| `summarize` | `provider`、`model`、`prompt`、`transcript`を指定して要約 |

v1の`setApiKey`と`deleteApiKey`は移行期間中の別名として受理する。APIキーの値を返す要求は設けない。

## 5. 現在の実装状況

### 実装済み

- `codex/v2-local-companion`開発ブランチ
- 製品バージョン2.0.4、build 7への更新
- YouTubeのSPA動画切替時にURL、watch DOM、内部プレイヤーの動画IDが一時的にずれる場合の速度・音量同期再試行
- content scriptの履歴上のURLや`getVideoData()`が旧動画を示し続ける場合でも、MAIN worldのライブURLとwatch DOMで安全に操作対象を確定
- YouTube内部APIの範囲外でも0.1〜4倍を使える再生速度フォールバック
- 再生速度・音量の独立したホイール感度設定
- API認証情報を通常の設定画面へ移動
- Chrome用Manifest Version 3生成スクリプト
- Safari／Chromeで共有できる`browser` API互換化
- Safari／ChromeのNative Messaging呼出差の吸収
- プロバイダーとモデルを分離した拡張設定
- Swiftネイティブハンドラのプロバイダー共通メッセージ対応
- Rustのプロバイダー登録表、JSONプロトコル、OS秘密情報保管庫
- Gemini REST APIプロバイダー
- Chrome用Native Messagingホスト
- 開発用Chrome拡張IDの固定とmacOSユーザー領域へのCompanion登録ツール
- Chrome for Testingの実拡張からRust Companionへの`ping`成功
- テスト認証情報のOS保管庫への保存、存在確認、削除、削除後確認
- Rust単体テストと実行ファイルを通すフレーム往復テスト

### 未実装・未検証

- Rust静的ライブラリをAppleターゲットへリンクするForeign Function Interface（FFI、他言語関数呼出境界）
- macOS Chrome用の署名・公証済みCompanionインストーラー
- Windows Chrome用のコード署名済みCompanionインストーラー
- Chrome実拡張と実Companionの字幕要約E2E回帰試験
- Windows実機でのCredential ManagerとNative Messaging試験
- iPhone／iPad実機のモバイルYouTube字幕DOM試験
- Gemini以外の実プロバイダー
- Service Worker再起動後の要約ジョブ復元
- APIキーを使ったGemini実通信試験

## 6. 次の実装順序

1. 既存の字幕fixtureを実Rust Companionへ渡し、Gemini通信だけをローカルmockへ差し替えたE2E試験を作る。
2. プロバイダー別・プロセス横断の送信間隔制御と429再試行を実装する。
3. RustコアをApple向け`staticlib`として公開し、SwiftのGemini固有処理を段階的に置き換える。
4. macOS用PKGまたはDMG、Windows用MSIまたはMSIXのインストール／アンインストールを作る。
5. Gemini以外のプロバイダーを一つ追加し、拡張側が無変更で切り替えられることを確認する。

## 7. 検証コマンド

```bash
npm run build:chrome
npm run test:version
npm run test:rust
npm run test:companion
npm run test:chrome-companion
node tools/test-compression.js
node tools/test-playback-browser.js
node tools/test-extension-browser.js
```

Chromeの自動試験はSafari固有のNative Messaging、Keychain、描画を証明しない。SafariはXcodeビルド、Simulator、実機確認を別に記録する。
`test:chrome-companion`は一時Chromeプロファイルだけへホストを登録するmacOS用試験であり、Windows版の登録試験はインストーラー実装時に追加する。
