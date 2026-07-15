# YouYakuTube MVP 実装計画

> このファイルは承認済みの実装計画のリポジトリ内コピーです。セッションやプロジェクトを再生成しても文脈を失わないための保険として保存しています。
> 別セッションで再開する場合は「`docs/IMPLEMENTATION_PLAN.md` に従って実装を続けて」と伝えれば継続できます。
> 元プラン: `~/Library/Developer/Xcode/CodingAssistant/ClaudeAgentConfig/plans/snazzy-crunching-wombat.md`
> 仕様書: `knowledge-base/03_Atomic-notes/YouTubeワンクリック要約Safari拡張機能.md`

## Context（なぜ作るか）

仕様書に基づき、YouTube のサムネイル上に「YouYaku」ボタンを重ね、ページ遷移せず 1 クリック/タップで Gemini による日本語要約を表示する Safari Web Extension（macOS/iOS 共通）を作る。

現状の Xcode プロジェクトは **macOS 専用テンプレートの初期状態**（`SDKROOT = macosx`、iOS ターゲットなし、`example.com` マッチの hello サンプル）で、実装はゼロベース。

### 目線合わせ済みの方針
- **1=現行縦断**: サムネにボタン挿入 → 動画 ID 取得 → 字幕テキスト取得 → ネイティブ経由で Gemini API 要約 → 要約表示、のサムネイル要約パスを一気通貫。動画ページでは YouTube 標準 Gemini パネルの自動表示・自動要約を別系統として扱う。
- **2=拡張ポップアップ設定**: 無料 Apple ID 前提のため、API キーとモデル/プロンプト設定は Safari ツールバーの拡張ポップアップで扱う。
- **3=macOS/iOS 両対応**: **Xcode の Multiplatform Safari Extension App テンプレートでプロジェクトを再生成**（現状テンプレートは破棄）。

### 現行スコープ（2026-07-15 時点）
含む: 共通サムネボタン / 字幕テキスト経路によるサムネイル要約 / YouTube標準Geminiパネルの自動表示・自動要約 / 要約表示 / BYOK 設定 / 端末内キャッシュ / デバッグログの storage.local とネイティブファイルへのミラー保存。

一時停止: Gemini API に YouTube URL を直接渡す方式。実測で要約作成に約1分かかり、動画ページを開いてYouTube標準Geminiで要約する経路より遅いため、現行実装ではコメントアウト相当の扱いにする。

除外（将来）: 音声文字起こし経路 / YouTubeネイティブアプリの操作 / Safari外ブラウザのiOS拡張。

---

## アーキテクチャ

要約リクエストは **APIキーを JS/Web ページへ一切渡さない**ため、次の経路で処理する（仕様「構成」準拠）:

```
content.js (ボタン/DOM/表示)
  → background.js (受付・重複排除・キャッシュ・ネイティブ通信)
    → SafariWebExtensionHandler.swift (Keychain からキー読取 → Gemini API 呼出 → 要約返却)
```

Gemini 呼び出しを**拡張機能のネイティブハンドラ**で行うことで、キーはネイティブに閉じ、macOS/iOS で同一コードが動く。ユーザーは無料 Apple ID（Personal Team）前提のため App Groups / Keychain Sharing は使わない。API キーは拡張ポップアップから native messaging 経由で拡張自身の Keychain に保存し、モデル名・プロンプト・キャッシュ設定は `browser.storage.local` に保存する。

---

## 手順

### Step 0（ユーザー手動 / Xcode GUI）— 前提

テンプレート生成は GUI 操作のため代行不可。ユーザーが以下を実施:

1. Xcode で File > New > Project > macOS（または Multiplatform）> **Safari Extension App**、Type=**Web Extension**、product 名 `YouYakuTube`、iOS/macOS 両プラットフォームを含めて生成（現 `.xcodeproj` を置換）。同じパス `~/Github/YouYakuTube` に生成する。
2. 無料 Apple ID（Personal Team）で provisioning を壊さないため、App Groups / Keychain Sharing capability は追加しない。
3. macOS サンドボックスを有効にする構成へ変える場合のみ、Extension 側の Outgoing Network Connections (Client) を確認する。
4. `knowledge-base/` フォルダはディスク上に残るので影響なし。

生成物の想定レイアウト（テンプレート標準）:
- `Shared (App)/` … Safari 拡張の有効化案内を表示するコンテナアプリ
- `Shared (Extension)/` … `SafariWebExtensionHandler.swift` + `Resources/`（manifest/content/background/popup/_locales/images）
- `iOS (App)/` `macOS (App)/` `iOS (Extension)/` `macOS (Extension)/` … プラットフォーム固有 Info.plist / entitlements / エントリポイント

**再開時に必要な実測情報**（生成後に確認して伝える）: 実際のフォルダ名、Bundle ID プレフィックス、無料 Apple ID 前提で capability を追加していないこと。

### Step 1 — WebExtension マニフェスト（`Shared (Extension)/Resources/manifest.json`）
- `content_scripts.matches`: `*://www.youtube.com/*`, `*://m.youtube.com/*`
- `host_permissions`: 上記 YouTube ドメイン
- `permissions`: `storage`, `nativeMessaging`
- `background`: service worker（`background.js`, module）維持
- `_locales/en/messages.json` + `ja` を YouYakuTube 用に更新（表示名/説明）

### Step 2 — Content Script（`Resources/content.js`）
- サムネ検出: `a#thumbnail[href]`, `ytd-thumbnail a`, Shorts (`a[href*="/shorts/"]`) を対象
- 動画 ID 抽出（純粋関数 `extractVideoId(href)`）: `watch?v=`, `/shorts/`, `youtu.be` を正規化 → `https://www.youtube.com/watch?v=<id>`
- ボタン挿入 `insertSummaryButton()`: サムネ右下に `.summary-button`（`data-video-id`）をオーバーレイ。タップ領域 44pt 以上。重複挿入防止マーカー
- `MutationObserver` で動的追加サムネに追従（一覧差し替え対応）
- クリック: `preventDefault`/`stopPropagation`（遷移抑止、キーボード/アクセシビリティ維持）→ ボタンを進捗表示へ → `browser.runtime.sendMessage({type:"summarize", videoId, url, title, channel})`
- 結果表示: macOS=サムネ近傍ポップオーバー / iOS=画面下部シート（`m.youtube.com` or タッチ判定で切替）。表示項目: 概要 / 重要ポイント / 視聴すべき箇所（timestamp 付）。補助操作: 動画を開く・コピー・再生成・詳細な要約
- 進捗表示は操作から 200ms 以内（同期的に即時切替）
- YouTube動画ページでは、設定に応じて動画を自動停止し、YouTube標準の「質問する」ボタンからGeminiパネルを開き、「動画を要約して」チップ/ボタンを自動クリックする。
- 自動要約では入力欄へ「動画を要約して」を送信するフォールバックは使わない。誤って「関連コンテンツをおすすめして」「クイズに答える」などの追質問チップを押すリスクがあるため、公式の要約チップ/ボタンだけを対象にする。
- YouTubeはSPA遷移で前動画のGeminiパネルが残ることがあるため、動画IDごとに自動オープン状態を管理する。

### Step 3 — Background（`Resources/background.js`）
- `onMessage("summarize")`:
  - キャッシュキー `videoId + model + promptVersion + language` で `browser.storage.local` 参照（TTL 24h）。ヒット時即返却（1s 以内目標）
  - 同一 videoId の in-flight を Map で束ね、同時リクエストを 1 件に集約
  - 未ヒット時 `browser.runtime.sendNativeMessage` でネイティブへ委譲 → 結果をキャッシュ保存 → 返却
- 設定（model/prompt）取得は初回にネイティブへ問い合わせ or storage 同期

### Step 4 — ネイティブハンドラ（`Shared (Extension)/SafariWebExtensionHandler.swift`）
- 受信メッセージを解析（type/videoId/url/title/channel）
- `KeychainStore`（Step 6）から APIキー、共有 UserDefaults からモデル名/プロンプトを取得
- **字幕テキスト入力**: background が取得できた字幕テキストを Gemini API へ渡し、日本語プロンプトで要約する。URL直接入力は速度面の理由で現行経路から外す。
- 指数バックオフで最大 2 回再試行、180s タイムアウト
- 返却: 解析済み JSON（失敗時はプレーンテキスト fallback）。**キーはログ/返却に一切含めない**
- 新規補助型を同ターゲットに追加: `GeminiClient.swift`, `SummaryModels.swift`（Codable）, `KeychainStore.swift`, `AppSettings.swift`

### Step 5 — 設定 UI（`Shared (Extension)/Resources/popup.*` + コンテナ案内）
- 無料 Apple ID 前提では App Groups / Keychain Sharing を使わないため、API キー設定は拡張ポップアップで行う。
- `popup.html` / `popup.js`:
  - API キー入力 → `sendNativeMessage({ type: "setApiKey" })` → 拡張自身の Keychain に保存
  - モデル名（既定: `gemini-2.5-flash`、変更可）
  - 要約プロンプト編集（既定プロンプト + リセット）
  - キャッシュ削除 / 無効化
  - API 利用量・課金状態の外部導線リンク（Google AI Studio）
- コンテナアプリは Safari 拡張の有効化案内と、設定はツールバーのポップアップで行う旨を表示する。

### Step 6 — ストレージ
- `KeychainStore`: 拡張自身のデフォルト Keychain アクセスグループで API キーを save/load/delete。API キーは JS / Web ページ / `browser.storage` へ返さない。
- `browser.storage.local`: model / prompt / promptVersion / cacheTTL / language / cacheEnabled と、端末内要約キャッシュを管理。

### Step 7 — エラー処理（仕様「エラー処理」表）
APIキー未設定→設定導線 / レート制限→待機時間+手動再試行 / 非公開・限定公開→対象外表示 / 字幕失敗→`caption-unavailable` 表示 / ネットワーク切断→キャッシュ表示 or 再試行 / DOM 変更→診断ログ記録。無反応を作らない。

### Step 8 — デバッグログ
- content/background/native の主要イベントを `browser.storage.local` に保持する。
- 同じログをネイティブ側の `Application Support/YouYakuTube/youyakutube-debug.jsonl` へ JSONL としてミラー保存する。
- ログ時刻はローカルタイムとタイムゾーンを含める。
- ポップアップからログをコピー・削除できる。削除時は storage.local とミラーファイルの両方を消し、削除前の非同期ミラー書き込みが復活しないよう世代番号で破棄する。

---

## 命名規則（仕様準拠）
Swift 型 UpperCamelCase（`GeminiClient`, `VideoSummaryService`）/ 関数・変数 lowerCamelCase（`requestSummary(for:)`, `videoID`, `isLoading`, `hasCaption`）/ JS lowerCamelCase（`insertSummaryButton`）/ HTML class・data 属性 kebab-case（`summary-button`, `data-video-id`）。製品名/モジュール名/Bundle ID は分離。

## 対象外（現行版に含めない）
Gemini API への YouTube URL 直接入力、音声文字起こし、開発者共通 APIキー埋め込み。字幕抽出は実装対象だが、現時点では `caption-empty` / `caption-tracks-not-found` が残る未解決機能として扱う。

---

## 検証（Verification）

### ビルド
- `BuildProject`（xcode-tools MCP）で macOS スキームをビルド。`XcodeRefreshCodeIssuesInFile` で Swift 差分の即時診断。

### macOS 手動受け入れ（仕様「受け入れ条件」）
1. アプリ起動 → 設定で Gemini APIキー保存
2. Safari > 環境設定 > 機能拡張で YouYakuTube を有効化
3. `www.youtube.com` のホーム/検索結果でサムネに「YouYaku」ボタンが表示される
4. 1 クリックで処理開始・**動画ページへ遷移しない**・200ms 以内に進捗表示
5. 一般公開動画で日本語要約（概要/重要ポイント/視聴箇所）がポップオーバー表示
6. APIキーが Web ページ/コンソールログ/要約結果に露出しないことを Web Inspector で確認
7. エラー時（キー未設定/ネットワーク切断）に理由 or 再試行が表示される
8. 再操作でキャッシュから 1s 以内表示

### iOS
- iOS Simulator で iOS スキームをビルド → Safari で `m.youtube.com` を開き、ボタン表示・タップ・下部シート表示・44pt タップ領域を確認。

### 自動テスト（XCTest, `YouYakuTubeTests`）
- `KeychainStore` save/load/delete
- キャッシュキー生成（videoId+model+promptVersion+language）
- Gemini 応答 JSON パース（`SummaryModels` Codable、正常/壊れ JSON→plaintext fallback）
- 動画 ID 抽出ロジック（Swift 側にも移植 or JS 純粋関数を別途手動確認）
- 注: 仕様通り、XCTest は WebExtension JS / Safari UI を直接検証できないため、Safari 実行での手動受け入れ確認をもって完了とする。

---

## 未確定/リスク
- サムネイル要約用の字幕取得が安定していない。字幕あり動画でも `caption-empty` になるケースがある。
- YouTube標準GeminiパネルはDOM変更に弱いが、現時点ではChrome+Playwright/CDPプローブで得たセレクタに基づき安定化している。
- 非公開/限定公開動画は字幕・Geminiパネルのどちらでも対象外または不安定になり得る。
- macOS サンドボックスを有効にする構成へ変える場合は、拡張プロセスの Outgoing Network entitlement を確認する。

---

## 進捗（タスク）
- [x] Step 0: Multiplatform プロジェクト再生成（ユーザー手動）
- [x] Step 1: manifest.json を YouTube 対応に
- [x] Step 2: content.js 実装（CSS は JS 注入）
- [x] Step 3: background.js 実装
- [x] Step 4: ネイティブハンドラ + Gemini クライアント
- [x] Step 5: 拡張ポップアップ設定 UI + コンテナ案内
- [x] Step 6: 拡張 Keychain + browser.storage.local
- [x] Step 7: デバッグログの storage.local / JSONL ミラー保存
- [x] Step 8: YouTube標準Geminiパネルの自動表示・自動要約
- [ ] Step 9: 字幕取得経路の安定化
- [ ] Step 10: Safari 実機/Simulator 受け入れ検証
