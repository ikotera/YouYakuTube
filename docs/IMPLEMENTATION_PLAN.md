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

### 方針 v2（2026-07-15 改訂2・実測反映）

実測により方針を確定した。純正パネルは約10秒・API不要で安定寄り、Gemini API の YouTube URL 直接入力は約60秒かつ約20回で 429（無料枠の動画理解は重い）で標準経路にできない。よって **3経路構成** とする。

| 経路 | 内容 | API | 速度 | 位置づけ |
|---|---|---|---|---|
| ① 純正パネル自動化 | /watch で YouTube 純正 Gemini を自動操作して要約 | なし | 約10秒 | 主経路（要堅牢化） |
| ② 字幕→API 要約 | /watch でページ文脈から字幕取得 → generateContent(テキスト)で要約 | あり（軽量テキスト） | 速い | 確実な BYOK 経路 |
| ③ サムネ裏技取得 | 一覧から background fetch / InnerTube で字幕取得 → API 要約 | あり | 不確実 | 実験(R&D) |

- **URL 直接入力（動画理解）は標準経路から除外**（60秒＋TooManyRequest (429)）。使うとしても③の最終手段候補どまり。
- **全 API 経路に必須ガード**: 同時1件・最小送信間隔・Retry-After 尊重・日次上限ガード・強キャッシュ（連打 429 を防ぐ）。
- ② は `generateContent` の**テキスト要約**（動画理解ではない）を使い、`interactions` Beta は使わない。
- ③ の「非表示ウインドウ」: Safari は offscreen 非対応、window/tab は可視でチラつく、/watch は iframe 埋め込み不可。→ ウインドウ無しで **background fetch + `ytInitialPlayerResponse` 解析**、または **InnerTube `youtubei/v1/player`** を使う。ただし `timedtext` の pot トークン要求で空になる場合があり成功保証なし。

### 方針 v3（2026-07-16 字幕取得潰し込み後）

字幕取得は、`captionTracks` の検出までは成功しても本文取得で詰まるケースがあることが実測で確定した。`xjkZtUyIt7I` では `ja` / `en` のトラックと署名付き `baseUrl` を取得できたが、`/api/timedtext` はHTTP `200` かつ本文空、`tlang=ja` はHTTP `429`、InnerTubeのWEB/ANDROID/IOS contextはHTTP `403`、DOM文字起こしは `transcript-dom-empty` だった。Content Scriptからページ文脈でfetchしても結果は変わらなかった。

参考実装 `Kakulukian/youtube-transcript` は、Android InnerTubeを先に試し、失敗時にwatch HTMLの `ytInitialPlayerResponse` から `captionTracks[].baseUrl` を読み、XML/srv3字幕をパースする構造である。この主要経路は本プロジェクトでも試行済みなので、同実装はパースやエラー分類の参考にはなるが、`403` / 空本文 / `429` を突破する決定打ではない。

したがって、実装方針を次のように補正する。

| 経路 | 最新位置づけ | 理由 |
|---|---|---|
| ① 純正パネル自動化 | 主経路 | 約10秒、APIキー不要。YouTube DOM変更に弱いが、現時点で最も実用的 |
| ② 字幕→API要約 | 成功時だけ使う高速化候補 | 字幕本文取得が環境・動画・制限に左右される |
| ③ Gemini URL入力 | 明示的APIフォールバック | 遅く429リスクがあるが、字幕全滅時にも動作する可能性がある |

通常UXでは、字幕失敗で止めずに「字幕取得できないためURL解析に切り替えました」と表示して③へ進む。ただし③は同時1件、強キャッシュ、Retry-After尊重、日次上限、手動再試行制御なしに連打させない。

含む: 共通サムネボタン / ①②③ / 要約表示 / BYOK 設定 / 端末内キャッシュ / デバッグログ。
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
  - キャッシュキー `schema + videoId + model + promptVersion + language + sourceMode + detail + transcriptFingerprint` で `browser.storage.local` 参照（TTL 24h）。ヒット時即返却（1s 以内目標）
  - 同一 videoId の in-flight を Map で束ね、同時リクエストを 1 件に集約
  - 未ヒット時 `browser.runtime.sendNativeMessage` でネイティブへ委譲 → 結果をキャッシュ保存 → 返却
- 設定（model/prompt）取得は初回にネイティブへ問い合わせ or storage 同期

### Step 4 — ネイティブハンドラ（`Shared (Extension)/SafariWebExtensionHandler.swift`）
- 受信メッセージを解析（type/videoId/url/title/channel）
- `KeychainStore`（Step 6）から APIキー、共有 UserDefaults からモデル名/プロンプトを取得
- **字幕テキスト入力**: background が取得できた字幕テキストを Gemini API へ渡し、日本語プロンプトで要約する。URL直接入力は速度面の理由で現行経路から外す。
- 最大 2 回再試行、180s タイムアウト。初回・再試行を含む全HTTP送信を拡張全体で直列化し、Gemini 3.1 Flash Lite の15 RPM枠に対して送信開始間隔を最低5秒（最大12 RPM）空ける
- 返却: 解析済み JSON（失敗時はプレーンテキスト fallback）。**キーはログ/返却に一切含めない**
- 新規補助型を同ターゲットに追加: `GeminiClient.swift`, `SummaryModels.swift`（Codable）, `KeychainStore.swift`, `AppSettings.swift`

### Step 5 — 設定 UI（`Shared (Extension)/Resources/popup.*` + コンテナ案内）
- 無料 Apple ID 前提では App Groups / Keychain Sharing を使わないため、API キー設定は拡張ポップアップで行う。
- `popup.html` / `popup.js`:
  - API キー入力 → `sendNativeMessage({ type: "setApiKey" })` → 拡張自身の Keychain に保存
  - モデル名（既定: `gemini-3.1-flash-lite`、変更可。旧既定 `gemini-3.5-flash` は自動移行）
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
音声文字起こし、開発者共通 APIキー埋め込み。字幕抽出は実装対象だが、現時点では `caption-empty` / `caption-tracks-not-found` / `timedtext-empty` / `innertube-403` が残る未解決機能として扱う。Gemini API への YouTube URL 直接入力は主経路ではなく、字幕取得が失敗した場合の明示的なAPIフォールバックとしてだけ扱う。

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
- [x] Step 8: YouTube標準Geminiパネルの自動表示・自動要約（初版）

### 方針 v2 の作業トラック（2026-07-15 改訂2）
- [ ] T1: ①純正パネル自動化の堅牢化（寛容セレクタ・SPA遷移・重複クリック抑制・グレースフル失敗）
- [x] T2: ②/watch で字幕取得 → generateContent(テキスト)要約。全API経路に 429 ガード（同時1件/最小間隔/Retry-After/日次上限サーキットブレーカー/強キャッシュ）
- [ ] T3: ③サムネ裏技取得の R&D（background fetch → ytInitialPlayerResponse / InnerTube youtubei/v1/player、ホバー先読み）
- [x] T4: 通常経路を安定版 generateContent + `gemini-3.1-flash-lite` へ修正
- [ ] T5: Safari 実機 / iOS Simulator 受け入れ検証

### 方針 v3 の追加作業（2026-07-16）
- [ ] T6: 通常要約で、字幕取得失敗時にGemini URL入力へ自動フォールバックする。UIには「字幕取得できないためURL解析に切り替えました」と出す。
- [ ] T7: ベンチマークで、字幕失敗とURLフォールバックを別タスクとして記録する。`caption-empty` を `timedtext-empty` / `timedtext-429` / `innertube-403` / `transcript-dom-empty` へ分解する。
- [ ] T8: 診断モード以外では字幕取得の試行数を絞る。特に `tlang` 連続試行は429を誘発するため、通常経路では抑制する。
- [ ] T9: `Kakulukian/youtube-transcript` 相当の経路は「実装済み主要経路」として扱い、追加採用する場合はパーサや例外分類だけに限定する。

### DOM取得フロー再設計（2026-07-16）
- [x] modern `transcript-segment-view-model` と旧 `ytd-transcript-segment-renderer` の両方を抽出対象にする。
- [x] 説明欄展開・ページスクロール・パネル属性強制変更を廃止する。
- [x] 通常経路をcontent内のsingle-flight 1回に限定し、backgroundの重複DOM取得と600ms pollを廃止する。
- [x] URL動画IDと `ytd-watch-flexy[video-id]` の一致を確認し、SPA遷移時の処理を中断する。
- [x] desktop watch以外（mobile/Shorts）を早期に非対応として分類する。
- [x] 旧DOMのscope classを字幕行と誤認する曖昧セレクタを廃止し、semantic row tagを優先する。構造化抽出とパネル本文抽出のうち行数が多い方を採用する。
- [x] 非表示の古いtranscript panelを候補から除外する。
- [ ] Safari実機で成功動画・失敗動画・SPA連続遷移を受け入れ検証する。

### 字幕完全性・キャッシュ・Geminiレート制御（2026-07-16）
- [x] 動画尺に応じた最小行数・最小文字数を判定し、45秒超の動画では字幕末尾が動画尺の70%以上または末尾45秒以内に到達することを要求する。
- [x] DOM変化後、最低1.2秒観測し、同一字幕集合が800ms安定してから完成扱いする。最大待機は12秒。
- [x] 部分字幕は `transcript-partial-timeout` として失敗させ、Geminiへ送らない。
- [x] キャッシュを `caption-v2` へ更新し、字幕本文fingerprintをキーへ追加する。旧キャッシュや別内容の字幕要約は再利用しない。
- [x] Geminiの初回・5xx再試行を含む全HTTP呼び出しをネイティブ層で1本のFIFOへ直列化する。
- [x] Gemini 3.1 Flash Lite のプロジェクト表示値15 RPMに対し、HTTP送信開始を最低5秒間隔（最大12 request/分、20%余裕）とする。429時は `Retry-After` / `RetryInfo.retryDelay` をクールダウンに用いる。
- [x] 429のクォータ診断はmetric/id/value/model/locationだけをログへ残し、APIキーやproject IDは記録しない。
- [x] QuotaFailureの `PerDay` を短期レート制限と区別し、モデル別のRPDサーキットブレーカーを次の太平洋時間午前0時までUserDefaultsへ永続化する。
- [ ] TPM/RPDの事前ローカルカウンタは未実装。RPDはサーバーが超過を返した後の再送を止めるが、上限到達前の予告はしない。
- [ ] Safari実機で問題動画 `Qh6jg3FymXY` が完全字幕を取得して要約できること、連続要求が5秒以上離れることをログで確認する。

### 2026-07-16 旧DOM・モデル・クォータ追加修正

- `Qh6jg3FymXY` では `ytd-transcript-segment-renderer` が192件ある一方、旧セレクタの `[class*='transcript-segment']` が2個のPolymer scopeラッパーにも一致していた。外側要素だけを残す重複除去と組み合わさり、192行を捨てて2行として処理していた。
- semantic row tagを先に検索し、存在しない場合だけmodern classへフォールバックする。回帰DOMでは旧ロジック2件、新ロジック192件、解析192件を確認した。
- 既定モデルを公式の安定版コード `gemini-3.1-flash-lite` へ変更した。ユーザーのAI Studio画面で確認した当該プロジェクトの無料枠は15 RPM / 250K TPM / 500 RPDであり、プロジェクトや時期により変わり得る。
- 送信ゲートは理論最短4秒に対して5秒を採用し、初回と5xx再試行を含め最大12 RPMに制限する。
- RPD超過は `daily-quota` として分類し、次の太平洋時間午前0時までモデル別に停止する。UIは短い秒数での再試行を案内せず、リセット日時を表示する。
- RPD超過時点ですでに同じモデルのFIFOへ並んでいる要求もHTTP送信せず、`daily-quota` を即時返却する。
- `caption-unavailable` 専用UIを追加し、通常エラー画面から内部レスポンスキーの表示を除去した。
- 公式参照: [Gemini 3.1 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite)、[Gemini API changelog](https://ai.google.dev/gemini-api/docs/changelog)、[Rate limits](https://ai.google.dev/gemini-api/docs/rate-limits)

---

## 拡張の3プロセス構成（用語整理・2026-07-16）

ログの `source` はイベントを出した実行層を示す。3層は別プロセス・別言語。

| source | 実体 | 言語 | 役割 | build タグ |
|---|---|---|---|---|
| `content` | `content.js`（各タブのページ内注入） | JS | サムネのボタン挿入・純正パネル操作・結果表示。DOM を触る。タブ毎に1つ | `dev-…`（contentBuild） |
| `background`(bg) | `background.js`（Service Worker） | JS | 受付・重複排除・キャッシュ・字幕取得・native への橋渡し。DOM 無し。拡張で1つ | `bg-…` |
| `native` | `SafariWebExtensionHandler.swift`（appex） | Swift | Keychain・Gemini API 実通信・ログのファイル保存。Web から隔離 | `native-…` |

経路: `content` → (`sendMessage`) → `background` → (`sendNativeMessage`) → `native`。
- API キーは JS 側に置けないため native が保持し、Gemini 通信も native が行う。
- ① 純正パネル要約は `content` だけで完結（native/bg をほぼ使わない）。② 字幕→API は content→background→native の3層を通る。

## ログ基盤（2026-07-16 実装・検証済み）

- 絶対パス: `~/Library/Containers/com.ikotera.YouYakuTube.Extension/Data/Library/Application Support/YouYakuTube/youyakutube-debug.jsonl`
- Finder では `com.ikotera.YouYakuTube.Extension` が「YouYakuTube Extension」と**表示名置換**される（実名は不変）。到達は ⇧⌘G で絶対パス貼付 / 右クリック+Option でパス名コピー / `open`。
- 実装済み改善: ①native 側イベント記録（`DebugLogStore.record`：`set-api-key`/`delete-api-key`/`summarize-native-start`/`summarize-native-done`/`gemini-http`/`gemini-network-error`。**API キーは非記録**）②5MB 超で末尾3MB へローテーション ③popup にログパス表示。
- 検証: `set-api-key` が `source:native` / `build:native-20260716-0010` で出力を確認。`gemini-http`/`summarize-native-*` は API 要約経路（T2/T4）が走れば記録される。
