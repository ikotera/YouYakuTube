# YouYakuTube

YouYakuTube は、YouTube の文字起こしを取得して Gemini で日本語要約を作る Safari Web Extension です。macOS と iOS の共通 Xcode プロジェクトとして構成されています。

現行版 `v1.0.1` は、動画ページ上の YouTube 公式文字起こし DOM を読み取る方式に限定しています。字幕 URL の直接取得、InnerTube、YouTube 内蔵 Gemini パネルの自動操作、一覧サムネイルへのボタン追加は使用しません。

## 主な機能

- 動画ページを開いた時の自動要約
- YouTube の自動再生抑制
- 通常要約と詳細要約
- 時刻リンク付きの重要ポイント
- 動画タイトルへの答えを示す一文の結語
- 24時間の端末内キャッシュ
- Gemini 3.1 Flash Lite 向けの送信間隔制御
- API キーの Keychain 保存
- デバッグモード時の診断情報と JSONL ログ

## 動作の流れ

```mermaid
flowchart LR
    A["content.js<br>字幕DOM・画面UI"] --> B["background.js<br>キャッシュ・重複排除"]
    B --> C["SafariWebExtensionHandler.swift<br>Keychain・送信間隔制御"]
    C --> D["Gemini generateContent"]
```

1. `content.js` が文字起こしパネルをスクロールなしで開きます。
2. 旧形式と新形式の字幕 DOM を読み、動画尺に対する完全性を検査します。
3. `background.js` が同じ要求を一つへまとめ、キャッシュを確認します。
4. ネイティブハンドラが Keychain の API キーを使って Gemini を呼び出します。
5. 結果を YouTube ページ内の要約パネルへ表示します。

## 必要環境

- Xcode
- Safari
- Gemini API キー
- 任意: `FOT-BudoStd-L.otf`

FOT-Budo はリポジトリへ同梱しません。ビルド時に `~/Library/Fonts/` または `/Library/Fonts/` に同名ファイルがあれば、機能拡張のリソースへコピーします。見つからない場合はシステムフォントへフォールバックします。

## セットアップ

1. `YouYakuTube.xcodeproj` を Xcode で開きます。
2. macOS または iOS の App スキームをビルドします。
3. Safari の機能拡張設定で YouYakuTube を有効にします。
4. Safari ツールバーの YouYakuTube ポップアップを開きます。
5. API キーを初めて保存する場合はデバッグモードをオンにし、APIキー欄から保存します。
6. 必要に応じて要約プロンプト、詳細要約プロンプト、モデル、キャッシュ、動画ページの動作を設定します。

## 設定

| 項目 | 既定値 | 内容 |
|---|---:|---|
| 動画ページを開いたら自動的に要約する | オン | watch ページの準備後に要約を開始 |
| 動画の自動再生をしない | オン | 初回再生だけを停止し、ユーザーの再生操作は尊重 |
| デバッグモード | オフ | 内部ビルド番号、APIキー、ログ、診断を表示 |
| モデル | `gemini-3.1-flash-lite` | Gemini API のモデルコード |
| キャッシュ | オン | 字幕・タイトル・設定を含むキーで24時間保存 |

## セキュリティ

- API キーは拡張ネイティブ側の Keychain に保存します。
- API キーを Web ページ、`browser.storage.local`、要約結果、ログへ出しません。
- Gemini へ送る動画内容は、YouTube ページから取得した字幕テキストです。
- ログは認証情報らしいフィールドを除外し、最大サイズを超えると古い行を削ります。

## 開発時の確認

```bash
node --check "Shared (Extension)/Resources/content.js"
node --check "Shared (Extension)/Resources/background.js"
node --check "Shared (Extension)/Resources/popup.js"
node --check "Shared (App)/Resources/Script.js"
git diff --check
```

macOS の署名なしビルド例:

```bash
xcodebuild \
  -project YouYakuTube.xcodeproj \
  -scheme "YouYakuTube (macOS)" \
  -configuration Debug \
  -derivedDataPath /tmp/YouYakuTubeDerivedData \
  CODE_SIGNING_ALLOWED=NO \
  build
```

現在の設計判断は `docs/IMPLEMENTATION_PLAN.md`、iOS 版の開発計画は `docs/IOS_IMPLEMENTATION_PLAN.md`、Simulator の実行手順は `docs/IOS_SIMULATOR_RUNBOOK.md`、調査履歴は `docs/DEBUGGING_HISTORY.md`、残課題は `docs/OPEN_ISSUES.md` を参照してください。
