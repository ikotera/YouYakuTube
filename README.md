# YouYakuTube

YouYakuTube は、YouTube の文字起こしを取得して Gemini で日本語要約を作る Safari Web Extension です。macOS と iOS の共通 Xcode プロジェクトとして構成されています。

現行版 `v1.0.2` は、動画ページ上の YouTube 公式文字起こし DOM を読み取る方式に限定しています。字幕 URL の直接取得、InnerTube、YouTube 内蔵 Gemini パネルの自動操作、一覧サムネイルへのボタン追加は使用しません。

## 主な機能

- 動画ページを開いた時の自動要約
- YouTube の自動再生抑制
- デスクトップ版の速度・音量ボタン、横／縦ホイール操作、既定再生速度
- 動画を上部へ固定し、コメントなどを残りの領域でスクロールする表示
- 字幕量に連動する圧縮率指定（既定5倍）
- GUI に表示される編集可能な既定要約プロンプト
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
6. 必要に応じて圧縮率、要約プロンプト、モデル、キャッシュ、動画ページの動作を設定します。

## 設定

| 項目 | 既定値 | 内容 |
|---|---:|---|
| 動画ページを開いたら自動的に要約する | オン | watch ページの準備後に要約を開始 |
| 動画の自動再生をしない | オン | 初回再生だけを停止し、ユーザーの再生操作は尊重 |
| デバッグモード | オフ | 内部ビルド番号、APIキー、ログ、診断を表示 |
| 要約の圧縮率 | 5倍 | 字幕本文の文字数 ÷ 要約本文の目標文字数。2〜100倍を1倍刻みで指定 |
| デフォルトの再生速度 | 1倍 | デスクトップ動画を開く際に適用。0.1〜4倍、0.1倍刻み |
| ホイールで速度・音量を変更 | オン | 動画・追加ボタン上のみ有効。右／左で速度±0.1倍、上／下で音量±1%。YouTubeの速度設定と音量スライダーも同期 |
| 動画を上部に固定 | オン | デスクトップのみ。横幅と動画の縦横比に応じ、検索バーを除く画面全体まで拡大。コメントは残りの領域でスクロール（領域がなくなる場合あり） |
| 要約プロンプト | 既定文を表示 | GUI 上で既定文を直接微調整可能 |
| モデル | `gemini-3.1-flash-lite` | Gemini API のモデルコード |
| キャッシュ | オン | 字幕・タイトル・設定を含むキーで24時間保存 |

圧縮率5倍は、時刻タグと空白を除いた字幕本文に対し、要約本文をおおむね1/5にする指定です。Gemini の出力は確率的ですが、目標値の±10%を必須範囲として強く指示します。短い動画は構造を保つため最低300文字、極端な長文を避けるため最大20,000文字に調整します。

動画横の操作は `YouYakuTube → 速度＋ → 速度− → 音量＋ → 音量− → 現在値 → 動画固定` の順です。ここで変えた速度はその動画で使用し、次の動画には設定画面の既定速度を適用します。速度・音量操作では再生開始やシークは行いません。広告中は操作を停止し、本編へ戻った際に速度を再適用します。

ホイール操作はコメント欄・要約本文・入力欄では働きません。上下分割は全画面表示、ピクチャーインピクチャー（Picture-in-Picture）、幅700px未満または高さ500px未満のウィンドウで一時解除します。iOS／モバイル版のページには今回のデスクトップ再生操作を適用しません。

v1.0.2以降、通常表示から動画固定をオンにすると、YouTube自身のシアターモードへ切り替えてから固定します。オフにすると元の通常表示へ戻します（元からシアターモードなら維持）。YouTube側で通常表示を選び直した場合は固定を一時解除し、動画固定ボタンで再開できます。表示切替が失敗した場合は固定せず、エラーを表示します。

コード修正をユーザーへ渡す際は製品バージョンとビルド番号を更新します。更新対象は `AGENTS.md` に記載し、`node tools/test-version.js` で整合性を確認します。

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
node "tools/test-compression.js"
# agent-browser を使用した再生操作・分割表示の回帰テスト
node "tools/test-playback-browser.js"
# Chromeの実拡張で音量同期・通信を検証（字幕とnative応答はfixture、Gemini通信なし）
node "tools/test-extension-browser.js"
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

## ライセンス

個人用のソフトウェアで、無保証で提供します。サポートは行いません。

[MIT License](LICENSE-MIT) と [Apache License 2.0](LICENSE-APACHE) のデュアルライセンス（`MIT OR Apache-2.0`）です。使う人はどちらか一方を選んで、その条件に従ってください。
