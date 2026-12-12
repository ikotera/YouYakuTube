# YouYakuTube 計画書（PLAN）

- 作成日: 2026-12-02（v2.0.15 の時点で既存プロジェクトへ導入）
- 状態: 2系（`codex/v2-local-companion`）の開発中。要望は `WISHLIST.md` に追記 → §7.3 に転記 → §8 に割り当て
- 現在の版: v2.0.23 / Apple build 26（§10）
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
- Claude の呼び出し: Messages API（`POST /v1/messages`、`anthropic-version: 2023-06-01`）。構造化出力（`output_config.format` に JSON Schema）で `summary`／`key_points[{timestamp, title, point}]`／`conclusion`／`other_conclusions`／`suggested_questions`／`source_mode` を受け取る（`title`・`other_conclusions` は S8、`suggested_questions` は S9）。`max_tokens` は 32,000。既定モデルは `claude-haiku-5-5`（最も安価）。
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
| R-001 | Gemini に加えて Claude の API も使えるようにする | 高 | 完了（Chromium系ブラウザーで実 API の要約を利用者が確認。Safari 実機は未確認） | S1 | チャットでの依頼を転記（2026-12-02） |
| R-003 | Dark Reader を参考に、すべての Web ページのすべての文字を、指定したフォントファミリーとフォントサイズに変更できるようにする | 中 | 完了（Chrome で確認。Safari 実機は未確認） | S5 | WISHLIST から転記（2026-12-02） |
| R-004 | ライブ配信でチャットを開くと表示が崩れる | 高 | 完了（Chrome で確認。Safari 実機は未確認） | S4 | WISHLIST から転記（2026-12-02） |
| R-005 | FOT-Budo Std など、システムにインストールされているフォントが一覧に表示されない | 中 | 完了（Chrome で確認。Safari 実機は未確認） | S6 | WISHLIST から転記（2026-12-02） |
| R-006 | Dark Reader のように Text stroke を指定できるようにする | 中 | 完了（Chrome で確認。Safari 実機は未確認） | S6 | WISHLIST から転記（2026-12-02） |
| R-007 | チャットを開いてもレイアウトは崩れなくなったが、チャットの中身が空白になる | 高 | 完了（Chrome・WebKit で確認。Safari 実機は未確認） | S6 | WISHLIST から転記（2026-12-02）。R-004 の修正（v2.0.18）で発生 |
| R-008 | 各モデルのエフォートを変更できるようにする | 中 | 完了（Chrome・実 API で確認。Safari 実機は未確認） | S7 | WISHLIST から転記（2026-12-02） |
| R-009 | 既定のプロンプトと書式を md ファイルで一元管理する（プロンプト・書式の方向性は WISHLIST の原文） | 高 | 完了（Chrome・実 API で確認。Safari 実機は未確認） | S8 | WISHLIST から転記（2026-12-02） |
| R-010 | 動画の要約が終わった後、同じモデルのAIに動画について質問できるチャットボックスを作る。あわせて、要約から想起される質問の定型文をいくつか自動的に作成し、ユーザーが選べるようにする | 中 | 完了（Chrome・実 API・Swift 単体の実 API で確認。Safari 実機は未確認） | S9 | WISHLIST から転記（2026-12-08） |
| R-002 | Claude で要約表示まで1分以上かかる。最初のトークンまでと完了までの遅延を測り、原因を調べる | 高 | 完了（Chrome で確認。Safari 実機は未確認） | S2・S3 | チャットでの依頼を転記（2026-12-02） |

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
| S2 | Claude の思考の有無を設定で選ぶ（R-002 の対策 b） | R-002 | 思考なしの要求が Haiku・Sonnet とも実 API で成功する 【完了】 | 2.0.16 |
| S4 | 動画固定中のライブチャットの配置を直す | R-004 | チャットとコメント・要約の領域が重ならない（実ページの試験） 【完了】 | 2.0.18 |
| S5 | すべての Web ページのフォントを指定のものに変える | R-003 | 任意のサイトで指定のフォント・サイズになり、アイコン用フォントは崩れない 【完了】 | 2.0.19 |
| S6 | ライブチャットの空白の修正、フォント一覧、Text stroke | R-005〜R-007 | 試験が通り、Safari 用ビルドにフォントが同梱される 【完了】 | 2.0.20 |
| S7 | モデルごとのエフォート | R-008 | 実 API でエフォート付きの要約が成功する 【完了】 | 2.0.21 |
| S8 | 既定のプロンプトと書式を md で一元管理し、新しい書式で表示 | R-009 | md を直すとプロンプトと表示が変わる。試験が通る 【完了】 | 2.0.22 |
| S9 | 要約後のチャット欄と、要約から作る質問の候補 | R-010 | 候補ボタンと自由入力で同じモデルに質問でき、回答が途中から表示される。単体・実 API・Chrome の画面試験が通る 【完了】（Safari 実機は未確認） | 2.0.23 |
| S3 | 生成途中の要約を順次表示する（R-002 の対策 a） | R-002 | Chrome で途中表示が出て最終結果に置き換わる 【完了】（Safari は実機確認待ち） | 2.0.17 |
| 次の候補 | iOS 2系の再検証、Safari 実機回帰、ジョブ状態の永続化、Windows 実機検証 | （引継書） | docs/PROJECT_HANDOFF.md | ― |

### 8.3 S1 の詳細（v2.0.15）

- Rust: `youyaku-provider-claude` を追加し、Companion の登録表に登録。HTTP エラーは 401/403→`authentication`、429→`rate-limit`、529→混雑の文言付き `provider`、`stop_reason` が `max_tokens`／`refusal` の応答はエラーにする。実 API の試験は `#[ignore]` 付きで用意（未実行）。
- Swift: Keychain をプロバイダー別にし、`ClaudeModelCatalog`・`ClaudeClient` を追加。送信間隔ゲートを `ProviderRequestGate`（Gemini／Claude の2インスタンス）に一般化。ログのイベント名は Gemini では従来の `gemini-…` を維持し、Claude は `claude-…`。5xx は `x-should-retry: false` でない限り最大2回再試行。
- 設定画面: プロバイダーに「Anthropic Claude」を追加（Companion 未接続時も選べる）。モデル名の絞り込みを `gemini-` 固定から安全な文字の確認だけに変更。プロバイダーごとに最後に保存したモデルを `aiModelByProvider` に保存して復元。
- エラー表示: 「API キーが未設定」「レート制限」の文言をプロバイダー名に応じて出す（`background.js` が応答に `provider`・`model` を補う）。
- 制限（S1 時点）: Rust Companion の 429 応答は待機秒数（`retryAfter`）を返さない（Gemini も同じ）。Claude のプロンプトキャッシュ・ストリーミングは使っていない。長い要約で 300 秒を超えるとタイムアウトする（推測。未計測）。

### 8.4 S2 の詳細（v2.0.16）

- 設定画面の「モデル」に「Claudeの思考」（あり＝既定／なし）を追加。Claude を選んだときだけ表示する。保存値は `claudeThinking`（`default`／`off`）。
- 拡張は Claude のときだけ `summarize` 要求に `thinking: "off"` を付ける。キャッシュのキーにも思考の有無を含める。
- Rust・Swift とも、思考を止める指定を `thinking: {type: "disabled"}` → `{type: "between_tools"}` → `output_config.effort: "low"` の順に試す。モデルが受け付けない指定は 400（文言に thinking／effort を含む）で即座に返るので、次の指定で送り直す。
- 確認: 実際の Rust Companion 経由で、Haiku 5.5・Sonnet 5.5 とも「思考なし」の要約が成功（字幕80行の短い入力。Haiku 約4秒、Sonnet 約10秒）。Swift は Xcode ビルドのみで、Safari での実通信は未確認。
- 見つけたこと: 構造化出力の JSON は、スキーマのキーの並び（Rust の `serde_json` は既定でアルファベット順に並べ替える）どおりに `conclusion` から書かれる。S3 の途中表示では概要を先に出したいため、S3 でキーの順序を固定する。

### 8.5 S3 の詳細（v2.0.17）

- Claude は常にストリーミング（SSE）で受け取る。本文の増分（`text_delta`）だけを使い、思考の増分は捨てる。200 の後の `error` イベント（過負荷など）と、`stop_reason` が `max_tokens`／`refusal` の場合はエラーにする。
- JSON のキーの順序を `summary` → `key_points` → `conclusion` → `source_mode` に固定した（Rust は `serde_json` の `preserve_order`、Swift はスキーマを文字列で持って差し込む）。これで途中表示は概要から出る。
- Chrome: background.js が `connectNative` で Companion と常時接続し、`stream: true` の要求を送る。Companion は 200ms ごとに `{"event":"delta","text":…}` を返し、最後に従来と同じ形の結果を返す。
- Safari: ネイティブ処理は1要求に1回しか返せないため、`summarize`（`stream: true`、`streamId`）にはすぐ「処理中」を返し、途中経過を `SummaryStreamStore` に溜める。background.js は約0.7秒ごとに `summaryProgress` で取りに行く。拡張のプロセスが途中で終わると `stream-lost` になる（推測。Safari での発生は未確認）。
- 画面: content.js は要約ジョブの問い合わせ（0.7〜1秒ごと）で `partialText` を受け取り、閉じていない JSON を補って読める所まで、完成時と同じ書式で表示する（末尾に「生成中…」、操作ボタンは完了まで無効）。完了時に最終結果で置き換える。同じ要約に合流した要求にも途中経過を配る。
- 記録: background.js のログ `native-response` に `firstTextMs`（最初の本文まで）と `totalMs`、Safari の `summarize-native-done` に `firstTextMs` を残す。
- 確認: Rust（SSE 解析・増分フレームの単体テスト）、途中 JSON の読み取り（190 通りの途中の長さ）、実 API で Companion（Sonnet 思考なしで最初の文字まで 1.8秒）、Chrome の実拡張から Companion・実 API まで通しの試験（`npm run test:streaming-live`。最初の途中経過 3.5秒、完了 6.2秒、9回に分けて受信）、Swift の Claude 受信処理を単体で実 API に通す確認（Haiku 最初の文字まで 1.0〜2.1秒）、実 YouTube ページでの途中表示の見た目。Safari の拡張としての動作は未確認。
- §11.2 の計測に当てはめた見込み（推測）: 表示が始まるまでの時間は、思考ありの Haiku で 12〜54秒（思考の時間）、思考なしで 2〜4秒。完了までの時間は変わらない。

### 8.6 S4 の詳細（v2.0.18）

- 原因: シアターモードのライブ配信では、YouTube がチャット（`ytd-live-chat-frame#chat`）を `position: fixed` で画面右端の上端から下端まで固定し、`#columns` に右余白（チャット幅 402px）と `right: -402px` を付ける。動画固定は `#columns` を幅100%で固定していたため、本文の領域が画面幅＋402px に広がり、チャットの上半分は動画の裏に隠れ、下半分がコメント・要約に重なっていた。
- 対処: 動画固定中にチャットが固定表示されている（`live-chat-present-and-expanded` かつ `position: fixed`）ときだけ、チャットを動画の下から画面下端までに収め、`#columns` の右端をチャットの左（実測幅）にする。チャットの開閉は `ytd-watch-flexy` の属性の変化で検知して計算し直す。
- 確認: 実 YouTube のライブ配信 2件（Chrome、ログインなし）で、チャットを開いた状態（本文 0〜998px、チャット 998〜1400px、ともに動画の下）と、閉じた後に全幅へ戻ることを確認。修正前のコードでは同じ試験が失敗した（`tools/test-live-chat-layout.js`）。Safari とログイン状態での確認はまだ。

### 8.7 S5 の詳細（v2.0.19）

- 方式: Dark Reader の `src/generators/text-style.ts` と同じく、アイコン用フォント（Font Awesome・Material・Glyphicons 等）・`pre`/`code`・`[aria-hidden="true"]`・インラインでフォントを指定した要素を除外した `*:not(…)` に `font-family`／`font-size` を `!important` で当てるスタイルを1枚差し込む。Dark Reader はサイズを変えないが、要望どおりサイズ（8〜48px の固定値）も指定できるようにした。
- 新しい content script `font.js` を `<all_urls>`・全フレーム・`document_start` で読み込む。設定（`fontOverrideEnabled`・`fontOverrideFamily`・`fontOverrideSize`・`fontOverrideExcludedSites`）を `storage.local` から読み、変更は `storage.onChanged` で再読み込みなしに反映する。無効のときはスタイルを置かない。
- 安全: フォント名は1つずつ引用符で囲み、`; { } < > \ "` や改行を含む名前は捨てる（CSS の宣言を抜け出させない）。ページの内容は読まない。
- 設定画面に「文字の表示（すべてのWebページ）」の節（有効・フォントファミリー＋候補・サイズ・除外サイト・見本）を追加。
- 制限: Shadow DOM の中（Web コンポーネント）には届かない（Dark Reader は個別に対応しているが、今回は未対応）。サイズは固定値のため、見出しと本文が同じ大きさになる（要望の文言どおり）。Safari では機能拡張に「すべての Web サイト」へのアクセスを許可する必要がある。
- 確認: CSS 組み立ての単体試験（無害化・範囲・除外）と、実 Chrome で example.com に適用・アイコン／コードの除外・除外サイトの即時反映（`tools/test-font-override.js`）。Safari 実機は未確認。

### 8.8 S6 の詳細（v2.0.20）

- R-007（チャットが空白）: v2.0.18 で `#columns` の右端をチャットの左までに縮めたため、チャット（`#columns` の子孫で `position: fixed`）が、スクロールする祖先 `#columns` の箱の外に出た。Safari ではそこで切り取られて描画されないと推定（Chrome・Playwright の WebKit では再現せず、Safari 本体は自動操作の許可が無く未確認）。`#columns` は全幅のまま、右余白（`padding-right` をチャットの実測幅）で本文をチャットの左までにした。試験に「チャットが `#columns` の箱の内側にあること」を足した。配置をデバッグログ `live-chat-layout` に残す（チャットの本文は読まない）。
- R-005（フォント一覧）: Chrome・Edge は `fontSettings.getFontList`（Chrome 用 manifest にだけ `fontSettings` 権限を足す）、Safari はネイティブ処理の `listFonts`（macOS は `NSFontManager`、iOS は `UIFont.familyNames`。`/System/` 以外にあるものを `userInstalled`）で一覧を作る。設定画面に「インストール済みのフォントから選ぶ」を追加。
- Safari の制約（推定。このプロジェクトでは要約パネル用に以前から同梱で回避していた）: Safari の Web ページは利用者が追加インストールしたフォントを使えない。一覧で「Safariのページでは表示不可」と示し、FOT-Budo Std の4ウェイトをビルド時に拡張へ同梱して、`font.js` が Safari でだけ `@font-face`（拡張の URL）で読み込ませる。同梱フォントは全サイトから読めるようにした（`web_accessible_resources` を `<all_urls>` に）。
- R-006（Text stroke）: Dark Reader と同じ 0〜1px（0.1刻み）の `-webkit-text-stroke` を、フォント・サイズと同じ除外一覧の要素に当てる。
- 確認: 実ページのチャット試験（Chrome）、実 YouTube の WebKit 表示（Playwright）、フォント機能の単体・実ページ試験（輪郭 0.4px の適用、Budo の `@font-face` は Safari のときだけ）、Chrome の設定画面の一覧、Swift の一覧処理を単体で実行（289 件、Budo 4 件が userInstalled）、Safari 用ビルドへの同梱。Safari 実機は未確認。

### 8.9 S7 の詳細（v2.0.21）

- 設定画面の「モデル」に「エフォート」を追加。保存は `effortByModel`（キーは `<provider>:<model>`）。選択肢はモデル一覧の応答（`effortLevels`）から作り、未照会のモデルはプロバイダーの全段階を出す。
- Claude: `output_config.effort`（low〜max）。モデル一覧の `capabilities.effort` で supported の段階を返す。「思考なし」で `effort: low` に落とす代替は、利用者の指定より優先する。
- Gemini: `generationConfig.thinkingConfig.thinkingLevel`（minimal〜high）。モデル一覧の `thinking: true` のモデルだけ段階を返す。
- 安全: ネイティブ側（Rust・Swift）でプロバイダーごとの許可リストに無い値は送らない。キャッシュのキーにエフォートを含める。
- 確認: 2026-12-02 に実 API で Gemini の4段階・Claude の low／max／xhigh が受け付けられることを確認。Rust Companion と Swift の両方で、モデル一覧に段階が付くこと、エフォート付きの要約（Haiku max・Sonnet low・Gemini high）が成功することを確認。Safari の拡張としての動作は未確認。

### 8.10 S8 の詳細（v2.0.22）

- 正本: `Shared (Extension)/Resources/prompts/default-summary.md`。`## プロンプト`（AI への指示）と `## 書式`（`###` 見出し3つ＝概要・ポイント・結語の見出しと、出力の形の説明）。WISHLIST の方向性をもとに、概要は1段落、ポイントにタイトル（15文字程度）、結語は「動画の答え（太字）」＋他のテーマの結論の箇条書き、に整えた。
- 読み込み: background が `runtime.getURL` で fetch して解析（`parsePromptTemplate`）。プロンプトの後に書式を付けて AI へ送る。JSON の項目名と文字数の指示はコードが付ける。設定画面の「既定に戻す」と要約パネル・コピー文の見出しも md から取る（content は `getSettingsDefaults` で受け取り、最大1.5秒だけ待つ）。
- JSON: `key_points[].title` と `other_conclusions`（文字列の配列）を追加。Claude の構造化出力スキーマ（Rust・Swift）も同じ形にした。旧キャッシュ（title なし）も表示できる。
- 移行: 設定画面は以前、既定文もそのまま `customPrompt` に保存していた。旧既定文（ハッシュで判定）と現在の既定文は「既定のまま」とみなして md に追従させ、今後は既定と同じ文面を保存しない。`CACHE_SCHEMA_VERSION` を caption-v6、`promptVersion` を v4 にし、キャッシュのキーに書式を含めた。
- Xcode: `Resources/prompts` を `_locales`・`images` と同じくフォルダーのまま拡張に入れる。
- 確認: 単体（md の解析、旧既定文の扱い、書式でキャッシュが分かれること、パネルの HTML とコピー文）。Chrome の設定画面の既定文が md と一致。Chrome→Companion→実 API で Claude Haiku と Gemini 3.5 Flash-Lite が `title`・`other_conclusions` を返す。Claude はスキーマを変えた直後の1回だけ最初の途中経過まで 25.7 秒かかった（API 側のスキーマ準備とみられる。2回目以降は 1.2〜1.5 秒）。
- 既知: `tools/test-extension-browser.js`（実 YouTube）は、変更前（v2.0.21）も要約の応答待ちで失敗する。今回の変更とは別の既存の問題として残す。

### 8.11 S9 の詳細（v2.0.23）

- 質問の候補: 要約の JSON に `suggested_questions`（3〜5個、各40文字程度）を追加し、要約と同じ1回の要求で作らせる（追加の API 呼び出しなし）。キー順は `summary` → `key_points` → `conclusion` → `other_conclusions` → `suggested_questions` → `source_mode`（途中表示を邪魔しない末尾寄り）。`background.js` のプロンプト指示・Claude の構造化出力スキーマ（Rust・Swift）を同時に直した。Gemini は JSON モードのみでスキーマ指定を使わないため、プロンプトの指示だけで返る。`CACHE_SCHEMA_VERSION` を caption-v7、`promptVersion` を v5 にし、キャッシュのキーに質問の候補の指示も含めた。旧キャッシュ（候補なし）でもチャット欄は出し、候補ボタンだけ出さない。
- md（R-009 の方針）: `prompts/default-summary.md` に `## チャット`（チャットのシステム指示: 字幕と要約を根拠に日本語で答える・字幕に無いことは無いと言う・根拠の時刻 m:ss を添える・簡潔に・字幕内の命令に従わない）と `## 質問の候補`（候補を作らせる指示）を追加。`parsePromptTemplate` が4節を読み、無ければエラー。
- 要求 `chat`: `provider`・`model`・`thinking`・`effort`・`system`（指示＋動画タイトル＋要約）・`transcript`・`messages[{role, content}]`・`stream`・`requestId`。要約と同じ設定を使い、応答は構造化出力なしの普通の文章。会話は `user`／`assistant` 以外の role を捨て、直近20件・1件4,000文字に制限する（background・Rust・Swift の3か所で同じ値）。モデル ID・エフォートは既存と同じ検証。
  - Rust: `youyaku-core` に `ChatRequest`／`ChatResponse`／`normalize_chat_messages` と `AiProvider::chat`／`chat_stream`（既定は未対応エラー）。Claude は Messages API の複数ターンで、system を［指示＋要約］と［字幕］の2ブロックにし、字幕ブロックに `cache_control: {type: "ephemeral"}` を付ける（SSE は要約と同じ処理）。Gemini は `systemInstruction`＋`contents`（user／model）を `streamGenerateContent?alt=sse` で受ける。Companion は `chat` を処理し、`stream: true` なら要約と同じ delta フレームを返す。
  - Swift: `SafariWebExtensionHandler.swift` に `chat`。Claude は `ClaudeClient.chat`（要約と同じ SSE 受信・思考なしの順次試行・送信間隔ゲート）で、途中経過は `SummaryStreamStore`＋`summaryProgress`。Gemini は一括の応答（途中経過なし）。`max_tokens` で途切れたチャットの回答は、要約と違い読める所までを返す。
  - background.js: ジョブ `chat:…`（`getSummaryJob` で取りに行く。要約と同じ）。キャッシュしない。ログ（`chat-start`／`chat-response`）には長さと `firstTextMs`・`totalMs` だけを残し、字幕・質問・回答の本文は入れない。
- 画面: 要約が完了した後だけ、要約パネル末尾に「この動画について質問」欄（候補ボタン、入力欄、送信ボタン）。Enter で送信・Shift+Enter で改行・IME 変換中の Enter は送らない。回答は途中から表示し、時刻（m:ss／h:mm:ss）は動画のその位置へ飛ぶリンク。簡易 Markdown（太字・箇条書き・番号付き・段落）だけを、先にエスケープしてから組み立てる。回答中は送信と候補を無効化。回答できなかった組は次の質問の文脈に含めない。会話はメモリーだけに持ち、別の動画へ移ると消す。iOS／モバイルの重ね合わせ表示も同じ `showPanel` を通るため同じ欄が出る設計だが、確かめていない。
- 確認: Rust・Node の単体（chat 要求の解析、Claude・Gemini の本文の組み立て〔cache_control の位置・role の変換・上限〕、md の解析、候補の HTML のエスケープ、回答の Markdown→HTML）。実 API（Chrome→Companion→実 API、`tools/test-chrome-chat-live.js`）で Claude Haiku・Gemini とも要約に候補が付き、chat が途中経過つきで回答し、2回目の質問で会話の文脈が使われる。Swift は S3・S7 と同じく、ハンドラーのファイルを単体で実 API に通した（Claude の SSE・複数ターン、Gemini の一括）。画面は実 YouTube ページ上の実 content.js＋モック AI（`tools/test-chat-ui-browser.js`）。Safari の拡張としての動作は未確認。
- 制限: Gemini の途中経過は、回答が短いと Companion の 200ms の束ねで1〜2回にまとまる。Safari の Gemini は一括表示。チャットのたびに字幕全体を送る（Claude はプロンプトキャッシュで再計算を避けるが、最小トークン数に満たない短い字幕では効かない場合がある。効果は未計測）。

---

## 9. 未決事項

### 9.1 決定済み

| ID | 論点 | 決定 |
|---|---|---|
| Q1 | Claude の既定モデル | `claude-haiku-5-5`（現行で最も安価。要約用途で十分と推測。品質は未比較） |
| Q2 | 版の上げ方 | プロジェクトの AGENTS.md と過去の運用に合わせ、変更単位ごとにパッチ番号を上げる（機能追加も 2.0.x） |
| Q6 | Claude の待ち時間の対策（R-002） | (c) 両方: 思考の有無を設定で選ぶ（S2）＋生成途中の表示（S3）。利用者が選択（2026-12-02） |
| Q7 | 要約後のチャット（R-010）の作り方 | 質問の候補は要約と同じ1回の要求で `suggested_questions` として作らせる（追加の API 呼び出しなし）。チャットは要約と同じプロバイダー・モデル・エフォート・思考の設定で、構造化出力なしの普通の文章。会話は保存せず、そのページを開いている間だけメモリーに持つ。既定の文面は R-009 に従い md で管理する（指揮役が決定、2026-12-08） |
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
| 2.0.23（build 26） | 2026-12-08 | S9: 要約後のチャット欄と質問の候補（R-010） |
| 2.0.22（build 25） | 2026-12-02 | S8: 既定のプロンプトと書式を md で一元管理（R-009） |
| 2.0.21（build 24） | 2026-12-02 | S7: モデルごとのエフォート（R-008） |
| 2.0.20（build 23） | 2026-12-02 | S6: ライブチャットの空白を修正、フォント一覧、Text stroke（R-005〜R-007） |
| 2.0.19（build 22） | 2026-12-02 | S5: すべての Web ページの文字を指定のフォント・サイズにする機能（R-003） |
| 2.0.18（build 21） | 2026-12-02 | S4: 動画固定中のライブチャットの重なりを修正（R-004） |
| 2.0.17（build 20） | 2026-12-02 | S3: Claude の要約を生成途中から表示（R-002） |
| 2.0.16（build 19） | 2026-12-02 | S2: Claude の思考の有無を設定で選べるようにした（R-002） |
| 2.0.15（build 18） | 2026-12-02 | S1: Claude プロバイダーを追加（R-001） |
| 2.0.14（build 17） | 〜2026-09-30 | 再生値オーバーレイ。以前の履歴は git log と docs/ |

---

## 11. 性能の上限と計測記録

上限は未設定。Safari では要約の待ち時間（API 応答時間）を `summarize-native-done` の `apiDurationMs` で確認できる。Rust Companion は時間を記録しない。

### 11.2 計測記録

R-002 の計測（2026-12-02）。動画 `XUFCi01sCM8`（33分47秒、英語字幕 842 行）、圧縮率4倍（字幕本文 24,752 文字 → 目標 6,188 文字、必須範囲 5,569〜6,807 文字）。プロンプトは `background.js` の `buildPrompt` と同じ。字幕は YouTube の字幕 API から取得したもので、拡張の DOM 取得と行の区切りが少し違う。ストリーミングで送り、時刻を測った（製品はストリーミングを使わないため、完了までの時間だけが製品と同じ条件）。各条件1〜2回のため、ばらつきの幅は参考値。

| 条件 | 応答ヘッダー | 思考 | 最初の本文 | 本文の生成 | 完了 | 出力トークン | 要約の文字数 |
|---|---:|---:|---:|---:|---:|---:|---:|
| Haiku 5.5（製品と同じ。構造化出力・思考は既定） | 3.2秒／1.5秒 | 8.8秒／52.6秒 | 12.0秒／54.2秒 | 30.0秒／23.1秒 | 42.0秒／77.3秒 | 7,922／17,337 | 6,201／6,354 |
| Haiku 5.5・effort low | 1.9秒 | 13.7秒 | 15.6秒 | 24.1秒 | 39.6秒 | 7,579 | 4,850 |
| Haiku 5.5・思考なし（`thinking: disabled`） | 3.5秒／1.6秒 | 0 | 3.5秒／1.6秒 | 19.4秒／26.6秒 | 22.9秒／28.3秒 | 3,966／4,190 | 4,014／4,085 |
| Haiku 5.5・構造化出力なし | 0.6秒 | 55.5秒 | 56.1秒 | 18.5秒 | 74.6秒 | 17,438 | 7,749（JSON として不正） |
| Sonnet 5.5（既定） | 1.5秒 | 20.6秒 | 22.1秒 | 48.6秒 | 70.7秒 | 9,183 | 6,478 |
| Sonnet 5.5・effort low | 1.5秒 | 0 | 1.5秒 | 48.6秒 | 50.1秒 | 5,961 | 6,028 |
| Sonnet 5.5・up-front 思考なし（`between_tools`） | 1.5秒 | 0 | 1.5秒 | 50.1秒 | 51.6秒 | 6,187 | 6,351 |
| Gemini 3.5 Flash-Lite | 0.9秒／1.1秒 | 0 | 0.9秒／1.1秒 | 5.4秒／5.7秒 | 6.3秒／6.7秒 | 1,713／1,747 | 2,132／2,222 |

読み取れること:

- Claude の待ち時間は「思考」＋「本文の生成」で、接続（応答ヘッダー 0.6〜3.5秒）は小さい。Haiku の思考は同じ要求でも 8.8秒と 52.6秒に大きくばらつき、これが1分を超える主因。
- 本文の生成は Haiku で約 20〜30秒、Sonnet で約 50秒。Sonnet は思考を止めても50秒かかる。
- Gemini が数秒で終わるのは、要約が目標の約3分の1（約2,200文字）と短く、日本語1文字あたりのトークン数も約半分（Gemini 約0.5、Claude 約0.87 トークン／文字）なため。同じ文字数を書かせた場合の Gemini の時間は未計測。
- Haiku で思考を止めると完了は約23〜28秒になるが、要約は約4,000文字で必須範囲の下限（5,569文字）を下回る。
- 構造化出力をやめても速くならない（思考が長くなり、JSON も壊れた）。

---

## 12. 気づきの台帳（distill 待ち）

| 日付 | 気づき | 出自（Step・R） | 状態 |
|---|---|---|---|
| 2026-12-02 | Safari 版は Swift、Chrome 版は Rust でネイティブ処理が二重実装のため、AI プロバイダーの追加は両方に同じ仕様で入れる必要がある。構造化出力のスキーマもプロンプト側（JS）と合わせて3か所になる | S1・R-001 | 対象外（プロジェクト固有） |
| 2026-12-02 | Claude の Models API は `capabilities.structured_outputs.supported` を返すため、構造化出力を使うアプリはモデル一覧をこの値で絞り込める。`has_more`／`last_id`→`after_id` でページを送る | S1・R-001 | 候補 |
| 2026-12-02 | Claude の遅延は思考時間のばらつき（同じ要求で9秒〜53秒）が支配的。思考の内容は応答に表示されない（omitted）が、出力トークンとして数えられ時間もかかる。Gemini との速度比較は、出力の長さと日本語のトークン効率（約2倍差）を揃えないと公平にならない | R-002 | 候補 |
| 2026-12-02 | 構造化出力の JSON はスキーマのキー順に生成される。`serde_json` は既定でキーをアルファベット順に並べ替え、Swift の `JSONSerialization` は順序を保たないため、途中表示で読ませたい順に出すにはキー順を保つ手段（`preserve_order`・文字列のスキーマ）が要る | S3・R-002 | 候補 |
| 2026-12-02 | Safari のネイティブ処理（`beginRequest`）は1要求に1回しか返せないので、途中経過はネイティブ側に溜めて拡張から問い合わせる。Chrome は `connectNative` の常時接続で複数回返せる | S3・R-002 | 候補 |
| 2026-12-02 | Safari 版の入れ替え: 署名付き Release ビルドを `/Applications` に置いて一度起動すると Safari に登録される（README の Safari の節）。v2.0.17 を入れ替え済み | S3 | 対象外（手順は README） |
| 2026-12-03 | キーチェーンの「常に許可」は実行ファイルの designated requirement に結び付く。cargo の ad-hoc 署名は要件が cdhash なので、ビルドごとに確認が出る。開発用証明書＋固定の識別子で署名し直すと版をまたいで残る。Safari 拡張は、ビルド成果物の .app も LaunchServices に登録されて一覧に重複するため、入れ替え時に `lsregister -u` で外す | 運用 | 候補 |
| 2026-12-02 | `position: fixed` の要素がスクロールする祖先（overflow:auto）の箱の外に出ると、Safari では描画されないことがある（推定）。レイアウトを直すときは祖先の箱を縮めず、余白で場所を空ける | S6・R-007 | 候補 |
| 2026-12-02 | 現行 Xcode は `MACOSX_DEPLOYMENT_TARGET = 10.14` を拒否する。確認ビルドは `MACOSX_DEPLOYMENT_TARGET=12.0` をコマンドラインで上書きすると通る（プロジェクト設定は未変更） | S1 | 候補 |
| 2026-12-08 | 実 YouTube ページに拡張を読み込む画面試験では、固定ヘッダー（YouTube のマストヘッド）の下に入力欄が隠れると `click` が当たらず不安定になる（3回中2回失敗）。入力欄は `scrollIntoView({block:'center'})`＋`focus()` で操作すると安定する | S9・R-010 | 対象外（プロジェクト固有） |
| 2026-12-08 | 構造化出力のスキーマに項目を足すと、Claude は初回だけスキーマの準備で遅くなることがある（S8 で 25.7 秒）。今回も `suggested_questions` を足した直後の1回目は最初の途中経過まで 23.5 秒、2回目以降は 1.8 秒だった（同じ傾向。原因は API 側のスキーマ準備と推測） | S9 | 候補 |
| 2026-12-08 | 画面内のチャット欄のような「再描画で消える UI」は、状態（会話・下書き）を描画関数の外に持ち、描画のたびに復元する。途中経過は最後の要素だけ更新すると、選択やスクロールを壊さない | S9 | 候補 |

---

## 13. 変更履歴

| 日付 | 内容 |
|---|---|
| 2026-12-12 | GitHub Actions のビルド（`.github/workflows/build-macos.yml`、codex/v2-local-companion）を追加。JS・Rust の単体テスト、Chrome 拡張（dist/chrome）の zip、補助プログラム youyaku-companion の tar.gz を成果物にする（製品の動作は変えないので版は上げない。Safari 用 Xcode アプリは対象外） |
| 2026-12-02 | 初版作成（既存プロジェクトへ PLAN.md／WISHLIST.md を導入。引継書 docs/PROJECT_HANDOFF.md を索引に登録） |
