# YouYakuTube

YouYakuTube は、YouTube の文字起こしを取得し、ユーザーが選んだAI APIで日本語要約を作るWebExtensionです。macOS／iOS／iPadOS Safariと、macOS／Windows Chromeを同じコードベースから提供することを目指しています。

現行版 `v2.0.23` はローカルファースト版の開発系列です。運営者のクラウドを使わず、API認証情報はユーザー端末の秘密情報保管庫へ保存し、端末からAI APIへ直接接続します。v1.0.2は`release/1.x`ブランチと`v1.0.2`タグで保守します。

現在はGemini・Claudeの2プロバイダー、Chrome Native Messaging用Rust Companion、Chrome生成スクリプトまで実装済みです。Safariは既存のSwiftネイティブ処理を維持しながらプロバイダー共通プロトコルへ移行済みで、Rust静的ライブラリへの置換は次の開発段階です。字幕取得は引き続きYouTube公式文字起こしDOMだけを使います。

## 主な機能

- 動画ページを開いた時の自動要約
- デスクトップでは説明欄とコメント欄の間に要約を埋め込み表示（ヘッダー追従、本文はページと一緒にスクロール）
- 要約パネルの白抜きアイコンによる統合ヘッダー（再生／一時停止、音量、速度上／標準1倍／下、動画固定、圧縮率、再生成、コピー、戻る、本文の開閉）
- YouTube の自動再生抑制
- 透明背景のブランドロゴと、YouTubeの配色へ追従するデスクトップ操作列
- デスクトップ版の速度・音量ボタン、横／縦ホイール操作、既定再生速度
- 速度・音量の変更時に現在値を動画中央へ約2.4秒表示（YouTube標準操作にも対応）
- YouTubeのSPA動画切替中に生じる内部プレイヤーの更新遅延を吸収する速度・音量同期再試行
- 履歴上の古い送信元URLや内部動画IDに依存せず、操作直前のライブページを検証するプレイヤー同期
- 動画を上部へ固定し、コメントなどを残りの領域でスクロールする表示
- 字幕量に連動する圧縮率指定（既定5倍）
- GUI に表示される編集可能な既定要約プロンプト
- 時刻リンク付きの重要ポイント
- 動画タイトルへの答えを示す一文の結語
- 24時間の端末内キャッシュ
- AIプロバイダーの選択（Google Gemini／Anthropic Claude）と、プロバイダーごとのAPIキー保存
- モデル一覧の動的取得と、プロバイダー別の送信間隔制御（Gemini 5秒・Claude 2秒）
- Claudeの要約を生成途中から順次表示（概要→重要ポイント→結語の順。完了までコピー等は無効）
- 要約が終わった後に、要約パネルの末尾から同じモデルのAIへ動画について質問できるチャット欄。要約から作った質問の候補（3〜5個）をボタンで選ぶか、自由に入力して送信（Enter送信、Shift+Enter改行）。回答は途中から表示し、時刻（m:ss）は動画のその位置へ飛ぶリンクになる。会話はそのページを開いている間だけメモリーに持ち、保存しない
- API キーの Keychain 保存
- すべてのWebページの文字を指定のフォントファミリー・フォントサイズに変更（Dark Readerと同じく、アイコン用フォントとコード表示は除外。サイト単位で除外可能）
- デバッグモード時の診断情報と JSONL ログ

## 動作の流れ

```mermaid
flowchart LR
    A["content.js<br>字幕DOM・画面UI"] --> B["background.js<br>キャッシュ・重複排除"]
    B --> C{"実行ブラウザー"}
    C -->|"Safari"| D["SafariWebExtensionHandler.swift<br>Keychain"]
    C -->|"Chrome"| E["Rust Local Companion<br>Keychain / Credential Manager"]
    D --> F["選択したAIプロバイダー"]
    E --> F
```

1. `content.js` が文字起こしパネルをスクロールなしで開き、読み取り後は拡張機能が開いた文字起こしだけを閉じます。
2. 旧形式と新形式の字幕 DOM を読み、動画尺に対する完全性を検査します。
3. `background.js` が同じ要求を一つへまとめ、キャッシュを確認します。
4. ネイティブ処理がOSの秘密情報保管庫から選択中プロバイダーの認証情報を読みます。
5. 端末から選択したAI APIを直接呼び出します。運営者サーバーは経由しません。
6. デスクトップでは説明欄とコメント欄の間へ要約パネルを表示します。動画固定中は下側の領域に入り、ページ外のクリックでは閉じません。再生・要約の操作は一つのヘッダーに集約しています。iPhone／iPadとモバイルサイトでは従来の重ね合わせ表示を維持します。

### 統合ヘッダーの操作（デスクトップ）

左から、YouYakuTubeロゴと名称、ステータス（速度・音量・圧縮率）、再生／一時停止、音量大・小、速度上・標準1倍・下、動画固定、圧縮率上・下、再生成、コピー、戻る、閉じるの順に並びます。狭いカラムでは順序を保って折り返します。各アイコンにはツールチップと読み上げ用ラベルがあります。

- 自動要約がオフでもヘッダーは表示します。YouYakuTubeをクリックすると手動で要約できます。
- 速度は0.1倍、音量は1%、圧縮率は1刻み。速度メーターの針は速度上が2時、標準1倍が11時、速度下が8時です。
- 圧縮率の増減は設定保存のみで、APIを呼びません。「再生成」で選んだ圧縮率の要約を作成します。圧縮率を上げるほど短い要約になります。
- 「閉じる」は本文だけを折りたたみ、操作ヘッダーを残します。YouYakuTube、または折りたたみ後の開くボタンで復帰できます。既存の要約の再表示にはAPIを呼びません。
- 要約の処理中も再生・音量・速度を操作できます。YouTube側の再生／停止操作もヘッダーのアイコンへ反映します。

## 必要環境

- Xcode
- Safari
- Rust 1.88以降（Chrome Companion開発時）
- Node.js（Chromeパッケージ生成とテスト）
- agent-browser（実Chrome＋Companionの開発時E2E試験）
- Gemini API キー、または Claude API キー（Anthropic Console で発行）
- 任意: `FOT-BudoStd-L.otf`

FOT-Budo はリポジトリへ同梱しません。ビルド時に `~/Library/Fonts/` または `/Library/Fonts/` に同名ファイルがあれば、機能拡張のリソースへコピーします。見つからない場合はシステムフォントへフォールバックします。

## セットアップ

### Safari

1. `YouYakuTube.xcodeproj` を Xcode で開きます。
2. macOS または iOS の App スキームをビルドします。
3. Safari の機能拡張設定で YouYakuTube を有効にします。
4. Safari ツールバーの YouYakuTube ポップアップを開きます。
5. 通常表示されるAPI認証情報欄からAPIキーを保存します。
6. 必要に応じて圧縮率、要約プロンプト、モデル、キャッシュ、動画ページの動作を設定します。

コマンドで入れ替える場合（現行のXcodeはプロジェクトの最低対応macOS 10.14を受け付けないため、12.0を指定してビルドします）:

```bash
xcodebuild -project YouYakuTube.xcodeproj -scheme "YouYakuTube (macOS)" -configuration Release \
  -derivedDataPath /tmp/YYTRelease MACOSX_DEPLOYMENT_TARGET=12.0 -allowProvisioningUpdates build
scripts/install-safari-macos.sh /tmp/YYTRelease/Build/Products/Release/YouYakuTube.app
```

`scripts/install-safari-macos.sh`は、`/Applications`へコピーして一度起動し（これでSafariに登録される）、登録された版を表示します。Xcodeや試験のビルド成果物に残った同じ拡張の登録も外します。外さないと、Safariの機能拡張一覧にYouYakuTubeが2つ並びます（ファイルは消しません）。

SafariのAPIキーはSafari機能拡張専用のKeychain項目に保存されます。Chrome（Local Companion）で保存したキーとは共有しないため、Safariの設定画面で改めて保存してください。

### Chrome開発版

```bash
npm run build:chrome
npm run build:companion
npm run install:companion:macos
```

1. Chromeの拡張機能管理画面でデベロッパーモードを有効にします。
2. 「パッケージ化されていない拡張機能を読み込む」で`dist/chrome`を選択します。
3. macOSでは`npm run install:companion:macos`でNative Messagingホストを登録します。Companionは開発用証明書（Apple Development）と固定の識別子`com.youyakutube.companion`で署名し直します。キーチェーンの確認（「youyaku-companion wants to use your confidential information…」）で一度「常に許可」を押せば、以後のビルドでは出ません。証明書が無い環境ではad-hoc署名になり、ビルドのたびに確認が出ます。
4. 設定画面でAIプロバイダーを選び、そのAPIキーを保存します。

開発版の固定Chrome拡張IDは`pcmdploibdkffomopenpcajnincmajkl`です。Native Messagingの登録定義は`native/packaging/chrome`にもあります。Chrome Web Store提出時は`YOUYAKUTUBE_CHROME_STORE=1 npm run build:chrome`として開発キーを除外します。一般配布用の署名済みmacOS／Windowsインストーラーは未実装です。

### 複数PCへのローカル配布

コミット対象のChrome完成物を再生成します。

```bash
npm run release:chrome
```

別のPCでは、Chromeの拡張機能画面から`release/chrome-extension`を「パッケージ化されていない拡張機能」として読み込みます。固定拡張IDは全PCで共通です。要約APIを使うには、各PCへOS・CPUに対応したLocal Companionも登録してください。詳しい手順と現在の制約は`release/README.md`を参照してください。

### Windows Chromeへの導入

現時点では署名済みWindowsインストーラーを配布していないため、Windows PC上でLocal Companionを一度ビルドして登録します。Windows 10以降、Git、Chrome、Rust 1.88以降が必要です。RustはMicrosoft Visual C++（MSVC）ツールチェーンを選び、インストーラーに求められた場合はVisual Studio C++ Build Toolsも導入してください。Rustの公式手順は[Install Rust](https://www.rust-lang.org/tools/install)を参照してください。

1. このリポジトリをWindows PCへcloneまたはpullし、PowerShellでリポジトリのルートへ移動します。
2. Local Companionをリリースビルドします。

```powershell
cargo build --release --manifest-path native/Cargo.toml --package youyaku-companion
```

3. 次のPowerShellを同じ場所で実行します。実行ファイルとNative Messagingホスト定義をユーザーの`LocalAppData`へコピーし、現在のユーザーだけにChrome連携を登録します。管理者権限は不要です。

```powershell
$AppDir = Join-Path $env:LOCALAPPDATA "YouYakuTube"
$BuiltExe = Resolve-Path "native\target\release\youyaku-companion.exe"
$InstalledExe = Join-Path $AppDir "youyaku-companion.exe"
$ManifestPath = Join-Path $AppDir "com.youyakutube.companion.json"

New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
Copy-Item $BuiltExe $InstalledExe -Force

$Manifest = @{
    name = "com.youyakutube.companion"
    description = "YouYakuTube Local Companion"
    path = $InstalledExe
    type = "stdio"
    allowed_origins = @(
        "chrome-extension://pcmdploibdkffomopenpcajnincmajkl/"
    )
} | ConvertTo-Json -Depth 3

[System.IO.File]::WriteAllText(
    $ManifestPath,
    $Manifest,
    [System.Text.UTF8Encoding]::new($false)
)

reg.exe add "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.youyakutube.companion" `
    /ve /t REG_SZ /d $ManifestPath /f
```

4. Chromeで`chrome://extensions`を開き、デベロッパーモードをオンにします。
5. 「パッケージ化されていない拡張機能を読み込む」から`release/chrome-extension`を選択します。拡張IDが`pcmdploibdkffomopenpcajnincmajkl`であることを確認します。
6. Chromeを再起動し、YouYakuTubeの設定画面でAIプロバイダーを選び、そのAPIキーを保存します。

更新時はリポジトリをpullし、手順2〜3でCompanionを更新してから、`chrome://extensions`で機能拡張を再読み込みします。ChromeがWindows上のNative Messagingホストを見つける仕組みとレジストリ位置は[Chrome Native Messaging公式仕様](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)に準拠しています。Windows実機での導入・Credential Manager保存・要約通信は未検証であり、現段階では開発者向け手順です。

## 設定

| 項目 | 既定値 | 内容 |
|---|---:|---|
| 動画ページを開いたら自動的に要約する | オン | watch ページの準備後に要約を開始 |
| 動画の自動再生をしない | オン | 初回再生だけを停止し、ユーザーの再生操作は尊重 |
| デバッグモード | オフ | 内部ビルド番号、ログ、診断を表示。API認証情報欄は通常時も表示 |
| 要約の圧縮率 | 5倍 | 字幕本文の文字数 ÷ 要約本文の目標文字数。2〜100倍を1倍刻みで指定 |
| デフォルトの再生速度 | 1倍 | デスクトップ動画を開く際に適用。0.1〜4倍、0.1倍刻み |
| ホイールで速度・音量を変更 | オン | 動画・追加ボタン上のみ有効。右／左で速度±0.1倍、上／下で音量±1%。YouTubeの速度設定と音量スライダーも同期 |
| 再生速度ホイール感度 | 1倍 | 0.25〜4倍。高くすると同じホイール移動量で速度が多く変化 |
| 音量ホイール感度 | 2倍 | 0.25〜4倍。機種ごとのホイール入力差を補正 |
| 動画を上部に固定 | オン | デスクトップのみ。横幅と動画の縦横比に応じ、検索バーを除く画面全体まで拡大。コメントは残りの領域でスクロール（領域がなくなる場合あり）。ライブ配信のチャットを開いているときは、動画の下の右側にチャット、左側にコメント・要約を並べる |
| 要約プロンプト | 既定文を表示 | GUI 上で既定文を直接微調整可能 |
| AIプロバイダー | `gemini` | `gemini`（Google Gemini）または`claude`（Anthropic Claude）。APIキーはプロバイダーごとに保存 |
| モデル | `gemini-3.5-flash-lite`／`claude-haiku-5-5` | 保存済みAPIキーでモデル一覧を取得し、プルダウンから選択。Geminiは`generateContent`対応、Claudeは構造化出力（JSON Schema）対応のモデルだけを表示。プロバイダーを切り替えても、それぞれ最後に保存したモデルを復元 |
| 既定のプロンプトと書式 | `prompts/default-summary.md` | 既定のプロンプトと要約の書式（見出し・並び）の正本。`## プロンプト`・`## 書式`・`## チャット`（チャット欄のシステム指示）・`## 質問の候補`（質問の候補を作らせる指示）の4節を拡張が読み、書式の `###` 見出しが要約パネルの見出しになる。書き換えたら再ビルドする。設定画面で既定のまま保存した場合は md に追従し、書き換えた場合は利用者の文面を使う。書式を変えると以前のキャッシュは使わない |
| エフォート | 既定 | モデルごとに保存。Claudeは`output_config.effort`（low・medium・high・xhigh・max）、Geminiは`thinkingConfig.thinkingLevel`（minimal・low・medium・high。思考に対応するモデルのみ）。選択肢はモデル一覧のAPI応答から作る。キャッシュはエフォートごとに分ける |
| Claudeの思考 | あり | Claude選択時のみ表示。「なし」にすると要約を書く前の推論を止め、待ち時間が短く安定する（実測でHaiku 5.5の完了が42〜77秒→23〜28秒）。代わりに要約が目標文字数を下回ることがある。モデルが`disabled`を受け付けない場合は`between_tools`、それも不可なら`effort: low`で送り直す |
| キャッシュ | オン | 字幕・タイトル・設定を含むキーで24時間保存 |
| 文字の表示（すべてのWebページ） | オフ | オンにすると、すべてのWebページ（iframe内を含む）の文字を指定のフォントファミリー（カンマ区切りで代替を指定。インストール済みフォントの一覧から選択可）とサイズ（8〜48px。0で変更しない）、文字の輪郭（Text stroke、0〜1px。Dark Readerと同じ）にする。Safariのページは利用者が追加インストールしたフォントを使えないため、一覧で「Safariのページでは表示不可」と示す。FOT-Budo Std（W8・W12・W15を含む）はビルド時に拡張へ同梱し、Safariでも使える。アイコン用フォント・`pre`/`code`・インラインでフォントを指定した要素は変えない。適用しないサイトを1行1つで指定（サブドメインも対象）。保存すると開いているページにも即時反映 |

圧縮率5倍は、時刻タグと空白を除いた字幕本文に対し、要約本文をおおむね1/5にする指定です。AIの出力は確率的ですが、目標値の±10%を必須範囲として強く指示します。短い動画は構造を保つため最低300文字、極端な長文を避けるため最大20,000文字に調整します。

動画横の操作は `ロゴ＋YouYakuTube → 速度＋ → 速度− → X倍 → 音量＋ → 音量− → 音量Y% → 動画固定` の順です。ブランド部分には青いボタン背景を設けず、YouTubeの明暗テーマになじむ文字色を使います。ここで変えた速度はその動画で使用し、次の動画には設定画面の既定速度を適用します。速度・音量操作では再生開始やシークは行いません。広告中は操作を停止し、本編へ戻った際に速度を再適用します。YouTube内部APIが受理する0.25〜2倍では標準設定と同期し、その範囲外では動画要素へ直接適用します。

動画固定ボタンは、`design/concepts/video-pin-pictogram-candidates-v2.svg` のS5を基にした「画面＋中央の押しピン」のアイコンです。オフ時はアイコン全体をグレー表示します。採用ロゴの原画は `design/final/youyakutube-logo-source.png`、透明化した配布用原版は `design/final/youyakutube-logo-transparent-v2.png` です。拡張機能用の各サイズは透明な余白を維持して生成します。

ホイール操作はコメント欄・要約本文・入力欄では働きません。上下分割は全画面表示、ピクチャーインピクチャー（Picture-in-Picture）、幅700px未満または高さ500px未満のウィンドウで一時解除します。iOS／モバイル版のページには今回のデスクトップ再生操作を適用しません。

v1.0.2以降、通常表示から動画固定をオンにすると、YouTube自身のシアターモードへ切り替えてから固定します。オフにすると元の通常表示へ戻します（元からシアターモードなら維持）。YouTube側で通常表示を選び直した場合は固定を一時解除し、動画固定ボタンで再開できます。表示切替が失敗した場合は固定せず、エラーを表示します。

コード修正をユーザーへ渡す際は製品バージョンとビルド番号を更新します。更新対象は `AGENTS.md` に記載し、`node tools/test-version.js` で整合性を確認します。

## セキュリティ

- APIキーはAppleではKeychain、WindowsではCredential Managerへ保存します。
- API キーを Web ページ、`browser.storage.local`、要約結果、ログへ出しません。
- 選択したAI APIへ送る動画内容は、YouTubeページから取得した字幕テキストです。
- Chrome Companionはlocalhostポートを開かず、Chromeとの標準入出力だけを使います。

### Claude（Anthropic）の使い方

1. [Claude Console](https://platform.claude.com) でAPIキーを発行します（従量課金。Claude.ai の Pro／Max 契約とは別です）。
2. 設定画面の「モデル」で AIプロバイダーを `Anthropic Claude` にし、「API認証情報」にキーを入れて保存します。キーは Gemini とは別の項目として Keychain／Credential Manager に保存されます。
3. 「モデル一覧を更新」で利用できるモデルを選び、「設定を保存」を押します。既定は最も安価な `claude-haiku-5-5` です。
4. 要約は Messages API（`/v1/messages`）の構造化出力とストリーミングで JSON を受け取り、生成途中から表示します。Chrome は `connectNative` の常時接続で Companion から途中経過を受け取り、Safari はネイティブ側に溜めた途中経過を約0.7秒ごとに問い合わせます。出力上限は 32,000 トークンです。429（レート制限）は `retry-after` を待ってから「再生成」で再試行してください。月の利用上限（spend cap）に達した場合の429には待機秒数がありません。
- ログは認証情報らしいフィールドを除外し、最大サイズを超えると古い行を削ります。
- 文字の表示のため、`font.js` だけをすべてのWebページで読み込みます。設定の読み込みとスタイル1枚の差し替えだけを行い、ページの内容を読んだり外部へ送ったりしません。Safariでは、機能拡張にWebサイトへのアクセスを許可した範囲で働きます。

## 開発時の確認

```bash
node --check "Shared (Extension)/Resources/content.js"
node --check "Shared (Extension)/Resources/background.js"
node --check "Shared (Extension)/Resources/popup.js"
node --check "Shared (App)/Resources/Script.js"
node "tools/test-compression.js"
node "tools/test-partial-summary.js"
# 文字の表示（UNIT_ONLY=1 でCSS組み立てだけ。既定では実Chromeでexample.comを開く）
node "tools/test-font-override.js"
# agent-browser を使用した再生操作・分割表示の回帰テスト
node "tools/test-playback-browser.js"
# Chromeの実拡張で音量同期・通信を検証（字幕とnative応答はfixture、Gemini通信なし）
node "tools/test-extension-browser.js"
npm run build:chrome
npm run test:companion
npm run test:rust
npm run test:chrome-companion
# 動画固定中のライブチャットの配置（実YouTubeのライブ配信が必要。既定では実行しない）
node tools/test-live-chat-layout.js
# 実Claude APIで途中表示の経路を確認（利用枠を消費。既定では実行しない）
npm run test:streaming-live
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

2.0.0の構成と移行段階は`docs/V2_ARCHITECTURE.md`を参照してください。v1系の設計判断は`docs/IMPLEMENTATION_PLAN.md`、iOS版の検証計画は`docs/IOS_IMPLEMENTATION_PLAN.md`、Simulatorの実行手順は`docs/IOS_SIMULATOR_RUNBOOK.md`、調査履歴は`docs/DEBUGGING_HISTORY.md`、残課題は`docs/OPEN_ISSUES.md`に残しています。

## ライセンス

個人用のソフトウェアで、無保証で提供します。サポートは行いません。

[MIT License](LICENSE-MIT) と [Apache License 2.0](LICENSE-APACHE) のデュアルライセンス（`MIT OR Apache-2.0`）です。使う人はどちらか一方を選んで、その条件に従ってください。

第三者のコードの表示は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。
