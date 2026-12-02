# YouYakuTube 計画書（PLAN）

- 作成日: 2026-12-02（v2.0.15 の時点で既存プロジェクトへ導入）
- 状態: 2系（`codex/v2-local-companion`）の開発中。要望は `WISHLIST.md` に追記 → §7.3 に転記 → §8 に割り当て
- 現在の版: v2.0.15 / Apple build 18（§10）
- 参照アプリ: 無し（YouTube のページへ埋め込む拡張機能のため、見た目は YouTube の配色・部品に合わせる）
- 参考実装: 無し

本書は YouYakuTube の目的・仕様・ユーザー要望・実装ステップをまとめた単一の計画書（唯一の正本）である。要望の原文はユーザーが随時追記する [WISHLIST.md](WISHLIST.md)、AI はそれを §7.3 に転記して §8 に割り当てる。進め方は dotfiles の `shared-references/dev/workflow.md` に従う。ただし版の上げ方と検証の報告はプロジェクトの [AGENTS.md](AGENTS.md) を優先する（§10）。

既存の詳細文書は次のとおり。本書はその索引と、今後の作業の正本を兼ねる。

| 文書 | 内容 |
|---|---|
| [docs/PROJECT_HANDOFF.md](docs/PROJECT_HANDOFF.md) | 前任エージェント（Codex）からの引継書（2026-12-02）。検証の境界と優先作業 |
| [README.md](README.md) | 現行版の機能・設定・導入・テスト |
| [docs/V2_ARCHITECTURE.md](docs/V2_ARCHITECTURE.md) | 2系の設計意図（実装状況は v2.0.4 時点） |
| [docs/OPEN_ISSUES.md](docs/OPEN_ISSUES.md) | Safari・iOS・Windows の残課題（第5節は古い） |
| [docs/IOS_IMPLEMENTATION_PLAN.md](docs/IOS_IMPLEMENTATION_PLAN.md)・[docs/IOS_SIMULATOR_RUNBOOK.md](docs/IOS_SIMULATOR_RUNBOOK.md) | iOS の Gate A/B/C と Simulator 手順 |
| [docs/DEBUGGING_HISTORY.md](docs/DEBUGGING_HISTORY.md)・[docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) | 過去の調査・1系の設計 |

---

## 1. 目的と基本方針

### 1.1 目的

YouTube の公式文字起こし DOM から字幕を取得し、ユーザー自身の API キーで AI（Gemini／Claude）に日本語要約させ、動画ページに時刻リンク付きで表示する。あわせてデスクトップでは再生速度・音量・動画固定などの再生操作を提供する。macOS／iOS Safari と macOS／Windows Chrome を共通コードで保守する。

### 1.2 基本方針

| 方針 | 内容 |
|---|---|
| ローカルファースト | 運営者のクラウドを使わない。AI API へは端末から直接接続する（完全オフラインではない） |
| 秘密の扱い | API キーは Keychain／Credential Manager にだけ保存し、Web ページ・`storage.local`・ログ・JS へ返さない |
| 字幕の取得経路 | YouTube 公式文字起こしパネルの DOM だけ。timedtext／InnerTube への迂回はしない。不完全な字幕では AI を呼ばない |
| プロバイダー境界 | API 固有の URL・JSON・エラー解釈はプロバイダー実装（Rust crate／Swift の Client）に閉じ込め、拡張側は `provider`・`model` を渡すだけにする |
| 検証の区別 | Chrome の成功・fixture／mock の成功・Simulator・実機を区別して報告する（AGENTS.md） |

### 1.3 技術構成

| 層 | 技術 |
|---|---|
| ページ UI・字幕取得 | `Shared (Extension)/Resources/content.js`（WebExtension 共通） |
| キャッシュ・重複排除・プロンプト | `background.js`（MV3 Service Worker） |
| Safari のネイティブ処理 | `Shared (Extension)/SafariWebExtensionHandler.swift`（Keychain＋AI API） |
| Chrome のネイティブ処理 | `native/` の Rust Native Messaging Companion（`youyaku-core`／`-protocol`／`-provider-gemini`／`-provider-claude`／`-secrets`／`youyaku-companion`） |

Apple 版で Rust を staticlib としてリンクする移行は未着手。Safari は Swift 実装を使うため、プロバイダー追加は Rust と Swift の両方に入れる必要がある（§12）。

### 1.4 前提知識（knowledge-base）

- [[YouTubeワンクリック要約Safari拡張機能]] — 1系の初期仕様。Gemini 前提で書かれている
- [[YouTube DOMプローブとGoogle自動操作検知の回避]] — 実 YouTube をブラウザー自動操作で試すときの注意（ログイン状態・自動操作検知）
- [[AIサブスクリプションとAPI課金]] — Claude.ai の契約と API キーの従量課金は別系統。設定画面・README で混同させない

---

## 2. 対象範囲

| 区分 | 内容 |
|---|---|
| 主な対象 | macOS Safari、macOS Chrome（Rust Companion） |
| 準対象 | iPhone／iPad Safari（デスクトップ表示での要約は条件付き成功。モバイル DOM は要約非対応）、Windows Chrome（開発者向け手順のみ、実機未検証） |
| 対象外 | YouTube の URL を AI に直接解析させる経路、端末内での AI 推論、運営者サーバー |

---

## 3. UI 方針

YouTube の明暗テーマと部品に合わせる。デスクトップでは説明欄とコメント欄の間に要約パネルを埋め込み、操作は統合ヘッダーに集約する。版は設定画面（ポップアップ）の下部に `v<版>` で表示する。詳細は README の「統合ヘッダーの操作」。

---

## 4. 仕様（決定済みの主要事項）

### 4.1 AI プロバイダー

- 決定: Google Gemini（`gemini`）と Anthropic Claude（`claude`）を選べる。API キーはプロバイダーごとに別の項目で保存する。既定は従来どおり `gemini`。
- Claude の呼び出し: Messages API（`POST /v1/messages`、`anthropic-version: 2023-06-01`）。構造化出力（`output_config.format` に JSON Schema）で `summary`／`key_points[{timestamp, point}]`／`conclusion`／`source_mode` を受け取る。`max_tokens` は 32,000。既定モデルは `claude-haiku-5-5`（最も安価）。
- モデル一覧: Claude は `GET /v1/models`（`limit=1000`、`after_id` でページ送り）から、`claude-` で始まり、retired でなく、構造化出力に対応するものだけを新しい順に表示する。
- 送信間隔: Safari ではプロバイダー別のゲートで直列化する（Gemini 5秒・Claude 2秒）。429 の `retry-after` を優先する。Rust Companion は要求ごとに起動されるため、送信間隔の制御を持たない（従来どおり）。
- 決定理由: 構造化出力にすると、表示側の JSON 解析がコードフェンスや前置きの混入で失敗しない。スキーマは `background.js` の `buildPrompt` が指示する形と同じにし、Rust・Swift の両方に置く（変更時は3か所を揃える）。
- 受け入れる欠点と対策: スキーマがプロバイダー実装側に重複する。将来プロンプトの JSON 形を変えるときは `background.js`・`native/crates/youyaku-provider-claude`・`SafariWebExtensionHandler.swift` を同時に直す。

### 4.2 要約の長さ

字幕本文の文字数 ÷ 圧縮率（既定5倍、2〜100倍）を目標文字数とし、±10% を必須範囲としてプロンプトで指示する（最小300・最大20,000文字）。詳細は README と `background.js` の `summaryLengthPlan`。

---

## 5. 安全策

| 対象 | 対策 |
|---|---|
| API キー | OS の秘密情報保管庫だけに保存。Gemini の Keychain 項目（`com.youyakutube.gemini`）は v1 から据え置き、Claude は `com.youyakutube.claude`。Rust は `com.youyakutube.credentials`／アカウント名＝プロバイダー ID |
| ログ | 認証情報らしいキーを除外し、字幕本文を入れない |
| 不完全な字幕 | AI を呼ばずに `caption-unavailable` を返す |
| モデル ID | 英数字と `-_.` 以外を含むものは送らない（URL への注入防止） |

---

## 6. 未検証事項

| 項目 | 確認方法 |
|---|---|
| Claude の実 API 通信（モデル一覧・要約） | 実キーで `YOUYAKU_CLAUDE_API_KEY=... cargo test --manifest-path native/Cargo.toml -p youyaku-provider-claude -- --ignored`、および Chrome／Safari の設定画面からキー保存→モデル一覧→要約 |
| Safari 実機での Claude 選択・キー保存・要約 | 再ビルドした macOS アプリで確認（Chrome の結果では代用しない） |
| v2.0.11〜2.0.14 の Safari 実機確認 | docs/OPEN_ISSUES.md の各節 |
| iOS 2系の再検証、`m.youtube.com` の字幕 DOM | docs/PROJECT_HANDOFF.md「次の担当者が優先して行うこと」 |
| Windows 実機の Native Messaging と Credential Manager | README「Windows Chromeへの導入」 |

---

## 7. ユーザー要望

### 7.1 ユーザーによる要望（WISHLIST.md）

要望の原文は、プロジェクト直下の [WISHLIST.md](WISHLIST.md) にユーザーが書く。書式は1行に1要望を書き、行頭にハイフン（`- `）を付けない。要望と要望の間に空白行を1行挟む。補足がある場合は、空白行を挟まずに改行し、半角スペース2つで字下げしたうえで `- ` を付けた入れ子の箇条書きにする。優先度を付けたいときは末尾に「：必須／高／中／低」と書く。

### 7.2 管理ルール

- WISHLIST.md を元に1行1要望。ID は `R-連番`。要望の原文は書き換えない。
- チャットで受けた依頼は WISHLIST.md に1項目足してから 7.3 に転記する（備考に「チャットでの依頼を転記」）。
- 優先度: `必須`／`高`／`中`／`低`。状態: `未着手`／`検討中`／`計画済`／`完了`／`見送り`。

### 7.3 AI が管理する要望一覧

| ID | 要望 | 優先度 | 状態 | 対応ステップ | 備考 |
|---|---|---|---|---|---|
| R-001 | Gemini に加えて Claude の API も使えるようにする | 高 | 完了（実 API・Safari 実機は未確認） | S1 | チャットでの依頼を転記（2026-12-02） |

---

## 8. 実装ステップ

### 8.1 構成

```text
YouYakuTube/
├── Shared (Extension)/Resources/   WebExtension 共通（content/background/popup）
├── Shared (Extension)/SafariWebExtensionHandler.swift   Safari のネイティブ処理
├── native/                          Rust ワークスペース（Chrome Companion）
│   ├── crates/youyaku-core          プロバイダー共通型・登録表
│   ├── crates/youyaku-protocol      拡張との JSON プロトコル
│   ├── crates/youyaku-provider-gemini
│   ├── crates/youyaku-provider-claude
│   ├── crates/youyaku-secrets       Keychain／Credential Manager
│   └── apps/youyaku-companion       Native Messaging ホスト
├── tools/                           ビルド・試験スクリプト
└── release/chrome-extension/        コミットする Chrome 配布物（npm run release:chrome）
```

### 8.2 ステップ一覧

v2.0.14 までの経緯は git の履歴と docs/ を参照。本書の導入以降のステップを書く。

| Step | 内容 | 主な要望 | 完了条件 | 版 |
|---|---|---|---|---|
| S1 | Claude プロバイダーの追加（Rust・Swift・設定画面・エラー表示） | R-001 | 単体テスト・Companion 試験・Chrome 結合試験・Xcode ビルドが通る 【完了】 | 2.0.15 |
| 次の候補 | iOS 2系の再検証、Safari 実機回帰、ジョブ状態の永続化、Windows 実機検証 | （引継書） | docs/PROJECT_HANDOFF.md | ― |

### 8.3 S1 の詳細（v2.0.15）

- Rust: `youyaku-provider-claude` を追加し、Companion の登録表に登録。HTTP エラーは 401/403→`authentication`、429→`rate-limit`、529→混雑の文言付き `provider`、`stop_reason` が `max_tokens`／`refusal` の応答はエラーにする。実 API の試験は `#[ignore]` 付きで用意（未実行）。
- Swift: Keychain をプロバイダー別にし、`ClaudeModelCatalog`・`ClaudeClient` を追加。送信間隔ゲートを `ProviderRequestGate`（Gemini／Claude の2インスタンス）に一般化。ログのイベント名は Gemini では従来の `gemini-…` を維持し、Claude は `claude-…`。5xx は `x-should-retry: false` でない限り最大2回再試行。
- 設定画面: プロバイダーに「Anthropic Claude」を追加（Companion 未接続時も選べる）。モデル名の絞り込みを `gemini-` 固定から安全な文字の確認だけに変更。プロバイダーごとに最後に保存したモデルを `aiModelByProvider` に保存して復元。
- エラー表示: 「API キーが未設定」「レート制限」の文言をプロバイダー名に応じて出す（`background.js` が応答に `provider`・`model` を補う）。
- 制限: Rust Companion の 429 応答は待機秒数（`retryAfter`）を返さない（Gemini も同じ）。Claude のプロンプトキャッシュ・ストリーミングは使っていない。長い要約で 300 秒を超えるとタイムアウトする（推測。未計測）。

---

## 9. 未決事項

### 9.1 決定済み

| ID | 論点 | 決定 |
|---|---|---|
| Q1 | Claude の既定モデル | `claude-haiku-5-5`（現行で最も安価。要約用途で十分と推測。品質は未比較） |
| Q2 | 版の上げ方 | プロジェクトの AGENTS.md と過去の運用に合わせ、変更単位ごとにパッチ番号を上げる（機能追加も 2.0.x） |
| Q3 | push 先 | 2系は `codex/v2-local-companion` ブランチ。`main` は v1.0.2 の保守系列のため、2系を `main` へ入れない |

### 9.2 未決

| ID | 論点 | 選択肢 | AI の推奨 |
|---|---|---|---|
| Q4 | 既定プロバイダーを Claude に変えるか | gemini のまま／claude に変更 | 実 API で要約品質と費用を比べてから決める |
| Q5 | 2系を `main` に統合する時期 | Safari 実機回帰の後／iOS 再検証の後 | Safari 実機回帰の後 |

---

## 10. 版の履歴

版の上げ方は [AGENTS.md](AGENTS.md)（manifest・package.json・Cargo・Xcode 全構成・設定画面・README を一致させ、`CURRENT_PROJECT_VERSION` も増やす。`node tools/test-version.js` で確認）。

| 版 | 日付 | 内容 |
|---|---|---|
| 2.0.15（build 18） | 2026-12-02 | S1: Claude プロバイダーを追加（R-001） |
| 2.0.14（build 17） | 〜2026-09-30 | 再生値オーバーレイ。以前の履歴は git log と docs/ |

---

## 11. 性能の上限と計測記録

未設定。要約の待ち時間（API 応答時間）は `summarize-native-done` の `apiDurationMs` で確認できる。

| 日付 | 項目 | 条件 | 結果 |
|---|---|---|---|
| | | | |

---

## 12. 気づきの台帳（distill 待ち）

| 日付 | 気づき | 出自（Step・R） | 状態 |
|---|---|---|---|
| 2026-12-02 | Safari 版は Swift、Chrome 版は Rust でネイティブ処理が二重実装のため、AI プロバイダーの追加は両方に同じ仕様で入れる必要がある。構造化出力のスキーマもプロンプト側（JS）と合わせて3か所になる | S1・R-001 | 対象外（プロジェクト固有） |
| 2026-12-02 | Claude の Models API は `capabilities.structured_outputs.supported` を返すため、構造化出力を使うアプリはモデル一覧をこの値で絞り込める。`has_more`／`last_id`→`after_id` でページを送る | S1・R-001 | 候補 |
| 2026-12-02 | 現行 Xcode は `MACOSX_DEPLOYMENT_TARGET = 10.14` を拒否する。確認ビルドは `MACOSX_DEPLOYMENT_TARGET=12.0` をコマンドラインで上書きすると通る（プロジェクト設定は未変更） | S1 | 候補 |

---

## 13. 変更履歴

| 日付 | 内容 |
|---|---|
| 2026-12-02 | 初版作成（既存プロジェクトへ PLAN.md／WISHLIST.md を導入。引継書 docs/PROJECT_HANDOFF.md を索引に登録） |
