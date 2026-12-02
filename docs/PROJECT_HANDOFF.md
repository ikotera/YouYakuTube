# YouYakuTube プロジェクト引継書

作成日: 2026-12-02
対象: 次に開発・検証を担当するエージェント

## まず読むべきこと

YouYakuTube は、YouTube の公式文字起こし DOM から字幕を取得し、ユーザー自身の API キーで AI 要約する WebExtension です。運営者のクラウドは使わず、認証情報は端末の秘密情報保管庫へ保存します。AI プロバイダーには字幕とプロンプトが端末から直接送られるため、完全オフライン製品ではありません。

**現在の作業系列は `codex/v2-local-companion`、製品版は `v2.0.14`（Apple build 17）です。** `main` と `release/1.x` は v1.0.2 の保守系列です。2 系の Chrome／Rust Companion 実装を、1 系の Safari 実機実績と混同しないでください。特に **iPhone／iPad で 2.0.14 のエンドツーエンド動作が確認されたわけではありません**。

この文書は、現行ブランチのコード・README・設計／残課題文書と、本セッションおよび別セッション「iOS版の準備を開始」の記録を照合した引継ぎです。過去の試験は当時の版・端末・OS の事実として記し、現在の成功保証にはしません。

## プロダクトの到達点と検証の境界

| 対象 | 現在の構成・判明していること | 残る検証 |
|---|---|---|
| macOS Chrome | 共通 WebExtension と Rust Native Messaging Companion。2 系の実 Chrome 試験、UI・SPA 遷移の回帰試験あり。設定からモデルを動的選択できる。 | fixture／mock 試験と、実 YouTube 字幕→実 Gemini 通信を区別する。署名済み配布物は未実装。 |
| macOS Safari | 共通 WebExtension と Swift ネイティブハンドラ。1 系でユーザーが要約・再生操作を確認した履歴あり。 | 2.0.11〜2.0.14 の埋め込みパネル、統合ヘッダー、文字起こし自動クローズ、再生値オーバーレイ等を Safari で再確認する。 |
| Windows Chrome | `release/chrome-extension` と Rust Companion を使う開発者向け導入手順あり。 | Windows 実機でインストール、Credential Manager、Native Messaging、要約通信。署名済みインストーラーも未実装。 |
| iPhone／iPad Safari | 過去の iOS Simulator では「デスクトップ用 Web サイト」の字幕取得→Swift Native Messaging→Keychain→Gemini 要約に成功。iOS 用はデスクトップの埋め込みパネルではなく、重ね合わせ表示を維持。 | 2 系の再ビルドと iOS Simulator／実機での再試験。`m.youtube.com` の完全字幕 DOM は未確定で、現行コードは安全側で要約非対応。広告後の自動取得、端末固有のライフサイクルを確認する。 |

「ビルド成功」「fixture 試験成功」「Simulator 実通信成功」「実機成功」は別の証拠です。結果を報告するときは、版、ブラウザー、OS、端末、サイト表示モード、API が実通信か mock かを併記してください。

## アーキテクチャと主要ファイル

```text
YouTube の字幕 DOM
  → Shared (Extension)/Resources/content.js
      字幕取得・完全性検査、YouTube SPA 追従、UI とデスクトップ再生操作
  → Shared (Extension)/Resources/background.js
      キャッシュ、重複要求排除、プロンプト、送信間隔、ジョブ管理
  → Safari: Shared (Extension)/SafariWebExtensionHandler.swift
      Keychain と AI API 通信
    Chrome: native/ の Rust Native Messaging Companion
      macOS Keychain／Windows Credential Manager と AI API 通信
```

- `Shared (Extension)/Resources/popup.js` と関連 HTML/CSS: 通常設定（API キー、プロバイダー／モデル、圧縮率等）とデバッグ設定。
- `native/`: `youyaku-core`、`youyaku-protocol`、`youyaku-provider-gemini`、`youyaku-secrets`、`youyaku-companion`。将来の別 API はプロバイダー追加で受ける設計。現在の実プロバイダーは Gemini のみ。
- `tools/build-chrome.js`、`tools/build-release.js`: Chrome 開発版とコミット可能な `release/chrome-extension` を生成。`dist/` は開発生成物。
- `scripts/ios-simulator.sh`: iOS Simulator の build／install／launch。
- `tools/test-version.js`: 版と Apple build 番号の整合性検査。

Chrome Companion は localhost サーバーではなく、Chrome が必要時に起動する標準入出力の Native Messaging ホストです。Apple 側で Rust staticlib を Swift にリンクする移行は未完了で、現状の Safari は Swift 実装を使います。`background.js` の `jobs` と `inFlight` はメモリ上にあり、Service Worker 再起動後のジョブ復元・二重送信対策は将来課題です。

字幕取得の原則は「YouTube の公式文字起こしパネルの DOM のみ」です。非公式 timedtext／InnerTube への迂回は現行方針ではありません。旧 `ytd-transcript-segment-renderer` と新 `transcript-segment-view-model` を扱い、動画尺に対する字幕の完全性を検査します。DOM 変更時は曖昧な selector を増やす前に実ページと診断ログを比較してください。

## iOS セッションで得た事実

別セッション「iOS版の準備を開始」（Codex chat ID `019f6bfb-a9e7-73a2-8c53-fd1b49eda14f`）の履歴は次のとおりです。いずれも当時の 1 系実装を中心とした試験であり、2.0.14 の検証には置き換わりません。

1. iOS 18.6／iPhone 16 Pro Simulator でアプリの build・install・launch、Safari Web Extension の有効化、`m.youtube.com` への content script 注入、動画 ID と `<video>` の検出、自動再生抑制を確認しました。一方、当時の probe はモバイル表示の完全な文字起こし DOM を見つけられませんでした。「DOM が存在しない」と断定せず、Web Inspector で再調査する必要があります。現行 `content.js` はこの経路を `unsupported-mobile-dom` として扱います。
2. Safari の「デスクトップ用 Web サイト」では文字起こし 349 行、動画のおよそ 99.6% を覆う字幕を取得し、Native Messaging・Keychain・Gemini による要約と時刻付きパネル表示まで確認しました。これは iOS での**条件付き成功例**であり、動画群全体の成功率ではありません。
3. Keychain 保存で `-34018` が出た際、原因は署名無効の Simulator ビルドでした。ローカル ad-hoc 署名と iOS Extension の `application-identifier`／`keychain-access-groups` entitlement を整え、再試験で保存に成功しました。関連コミットは `23d80ec`。iOS 検証では `CODE_SIGNING_ALLOWED=NO` を付けないでください。
4. iOS デスクトップ表示で要約パネルが Safari ツールバーに隠れた問題は、ホスト名に依存しない iOS 判定と `visualViewport` 基準のサイズ計算で修正し、iOS 18.6 Simulator でユーザーが要約表示を確認しました。関連コミットは `4117132`。
5. iOS 26.5／iPhone 17 Pro Simulator では、縦横のパネル可視領域、Extension 許可、デスクトップ表示、349 行の字幕、Native 接続を確認しました。この特定の再試験では API キー未設定で、Gemini への実通信はしていません。また、字幕パネルを閉じた後の再要約で `caption-unavailable` が一度出ました。後の変更で最大 5 件のメモリ内字幕キャッシュが追加されていますが、再要約を現行版で再確認してください。
6. 冒頭広告への対策として、広告中は待機し本編安定後に字幕取得を始める処理、3 分の待機期限、メモリ内字幕キャッシュを追加しました（`ad2e009`）。iOS 26.5 Simulator で約 30 秒の広告は観察しましたが、当時 YouTube の WebContent が骨格画面で停止し、**広告終了→字幕取得→Gemini 要約の一連の成功は観察できていません**。

iOS の最優先判断は、モバイル表示で完全字幕を安全に取得できるか（Gate A）、取得できなければデスクトップ表示を実用的な暫定経路にできるか（Gate B）です。どちらも満たせない場合は要約不可を明示する Gate C とし、不完全字幕で AI を呼ばないでください。

## 次の担当者が優先して行うこと

### 1. 現行版の基準を固める

作業前に `git status --short --branch` で未コミット変更を確認し、現在のブランチ・HEAD・`package.json` の版を記録します。汚れた作業ツリーを勝手に破棄しないこと。現時点の調査では `codex/v2-local-companion` がリモート追跡先と同じ `d035969`、作業ツリーは clean でした。将来の作業では再確認してください。

```bash
node tools/test-version.js
node --check "Shared (Extension)/Resources/content.js"
node --check "Shared (Extension)/Resources/background.js"
node --check "Shared (Extension)/Resources/popup.js"
```

### 2. iOS 2 系を再検証する

`docs/IOS_SIMULATOR_RUNBOOK.md` に従い、まず利用可能な Simulator runtime／端末を確認してから build・install・launch します。runbook の「iOS 26.5 などがインストール済み」という記述は 2026-07-17 時点の記録で、現在の環境保証ではありません。iOS Simulator build は Keychain のため署名を残します。

```bash
xcrun simctl list devices available
scripts/ios-simulator.sh all
```

Safari で Extension と `youtube.com` アクセスを許可し、まずデスクトップ表示の短尺／長尺字幕あり・字幕なし動画で、完全性判定→実 API 要約→時刻リンク→パネル末尾→閉じて再要約を試します。続いて冒頭広告、本編切替、ホーム経由の SPA 遷移、画面回転、バックグラウンド復帰を試します。別枠で `m.youtube.com` の mobile DOM を Web Inspector とデバッグ用 `mobile-page-probe` で調べます。ログに API キー、Cookie、字幕本文を入れないでください。実機試験は Simulator と別の結果として扱います。

### 3. デスクトップ 2 系を回帰させる

`README.md` のテスト群を実行し、Chrome fixture／mock の成功と実ページ・実 Gemini 成功を分けて記録します。特に macOS Safari は `docs/OPEN_ISSUES.md` にある埋め込み要約パネル、統合ヘッダー、関連情報パネルの自動クローズ、再生速度 1 倍復帰、速度／音量オーバーレイ、動画固定、YouTube ホーム往復後の SPA 復帰を確認してください。Chrome の成功だけで Safari の解決とは報告しません。

### 4. 未完の設計を小さく進める

- iOS mobile DOM の調査結果に応じ、desktop/mobile の Page Adapter 境界を設計する。完全字幕が確認できるまで mobile 要約は有効にしない。
- Service Worker／Extension プロセスの再起動に備え、ジョブ状態の永続化と重複 API 呼び出し防止を設計する。
- Windows 実機の Native Messaging と Credential Manager を検証する。配布には OS／CPU 別の Companion と署名・インストーラーが必要。
- Apple 版の Rust staticlib 連携は、現行 Swift 実装を壊さない段階移行にする。Gemini 以外の API 対応はプロバイダー境界から追加する。
- Gemini の TPM／RPD 事前警告、指定圧縮率と実出力文字数の誤差は別課題として計測する。

## 変更・検証・版管理の約束

`AGENTS.md` が正本です。**コードを修正して渡す変更単位ごとに製品版を上げます。** `Shared (Extension)/Resources/manifest.json`、`package.json`、`native/Cargo.toml` の workspace version、Xcode の全ターゲット／全構成の `MARKETING_VERSION`、設定画面の初期表示、README の現行版を一致させ、`CURRENT_PROJECT_VERSION` も増やします。内部 dev/bg 番号だけでは足りません。`node tools/test-version.js` を実行します。この引継書のような文書のみの変更は、コード変更を伴わないため版を上げません。

Chrome の主な確認入口は `npm run build:chrome`、`npm run test:companion`、`npm run test:rust`、`npm run test:chrome-companion`、`node tools/test-compression.js`、ブラウザー試験の `node tools/test-playback-browser.js` と `node tools/test-extension-browser.js` です。最後に `git diff --check`。実ブラウザー試験には agent-browser と実行環境の準備が必要です。リリース用 Chrome フォルダは `npm run release:chrome` で再生成し、各 PC には別途 Companion を登録します。

API キーは Web ページ、拡張 storage、ログ、要約本文に入れません。診断時も要求 ID・状態遷移・動画 ID・行数など必要最小限にします。外部 API のモデル名・制限値は変わるため、固定の過去情報を根拠にせず現在の `listModels` 応答と公式情報で確認してください。

## 文書の読み方と食い違い

- [`../README.md`](../README.md): 現行 2.0.14 の利用・構成・テスト・配布。実装全体の最初の入口。
- [`IOS_IMPLEMENTATION_PLAN.md`](IOS_IMPLEMENTATION_PLAN.md): iOS の Gate、リスク、試験計画。2026-08-22 時点の記述があり、現行 2 系の完成状況とは区別する。
- [`IOS_SIMULATOR_RUNBOOK.md`](IOS_SIMULATOR_RUNBOOK.md): Simulator の実行と Web Inspector。端末／runtime 一覧は過去時点のもの。
- [`OPEN_ISSUES.md`](OPEN_ISSUES.md): Safari・iOS・Windows の残課題。API キーを「デバッグモード時のみ表示」とする第 5 節は古く、現行 README と設定 UI は通常表示に変更済み。
- [`V2_ARCHITECTURE.md`](V2_ARCHITECTURE.md): 2 系の設計意図。ただし「現在の実装状況」は v2.0.4／build 7 時点のスナップショットで、2.0.14 の現状を表していない。
- [`DEBUGGING_HISTORY.md`](DEBUGGING_HISTORY.md): 過去の不具合・診断経緯。解決済みかはコードと新しい試験で再判定する。
- [`../AGENTS.md`](../AGENTS.md): バージョン更新と Safari／Chrome の検証区別に関する運用規約。

本セッションの Codex chat ID は `019f6808-5e6b-7151-8d8e-50e55aa26310`、iOS セッションは上記 ID です。履歴を再調査するときは、当時のコメントや成功報告がどのコミット・端末・サイト表示モードを指すかを確認してください。
