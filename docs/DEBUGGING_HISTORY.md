# YouYakuTube デバッグ試行履歴

最終更新: 2026-07-16

## 背景

YouYakuTube は当初、一覧サムネイルからGemini APIへYouTube URLを渡して要約する構想だった。その後、URL直接経路が遅いこと、YouTube標準Geminiパネルの自動要約が高速であること、字幕取得が不安定であることが分かり、現行版は次の二系統に整理している。

| 系統 | 現状 |
|---|---|
| 動画ページの自動要約 | YouTube標準Geminiパネルを開き、「動画を要約して」チップ/ボタンを押す。現在は安定化済み |
| サムネイルからの要約 | 字幕テキスト取得後にGemini APIへ渡す。現在も `caption-empty` が残る |

## 試した方策

### Safari Web Inspector による手動調査

- YouTube動画ページのプレイヤー、動画メタデータ、Gemini入口ボタン、Geminiパネル、要約チップをElementsで確認した。
- 狭いSafari幅ではWeb Inspectorの表示領域も狭くなり、DOM状態の継続観察が難しかった。
- 手動調査では、Gemini入口ボタンは `you-chat-entrypoint-button` 系、要約チップは `you-chat-chips-data` 配下へ変わっていることを確認した。

### Chrome + Playwright/CDP プローブ

- Chromeを `--remote-debugging-port` 付きで起動し、手動ログイン後にCDP接続する方式を採用した。
- ログイン状態を保ったままYouTubeの実フローを最初から最後まで記録できた。
- Gemini入口ボタン、パネル表示、要約チップ、入力欄、送信ボタン、ビューポート変更、SPA遷移後の挙動をスナップショット化した。
- その結果、`yt` から `ytw` へのCSSプレフィックス変更や、関連動画サムネイル構造の変更を把握できた。

### Gemini要約チップのセレクタ更新

- 旧セレクタ:
  - `button.ytYouChatChipsDataChip`
  - `div.ytYouChatChipsDataChipWrapper button`
  - `you-chat-chips-data yt-chip-cloud-chip-renderer button`
- 新セレクタ:
  - `you-chat-chips-data button`
  - `button[class*="YouChatChipsDataChip"]`
- 固定プレフィックス依存を避け、`yt` / `ytw` の差分に耐える部分一致へ変更した。

### Geminiパネルの自動表示・自動要約

- `/watch` への遷移後、設定に応じて動画を停止し、YouTube標準の「質問する」ボタンをクリックする処理を追加した。
- Geminiパネルが開いた後、「動画を要約して」チップ/ボタンを自動クリックする処理を追加した。
- 一時期、要約チップが見つからない場合に入力欄へ「動画を要約して」と入力して送信するフォールバックを試した。
- そのフォールバックは「関連コンテンツをおすすめして」「クイズに答える」などの追質問チップや無関係ボタンを誤操作するリスクがあったため停止した。
- 現在は公式の要約チップ/ボタンのみを自動クリックする。

### YouTube SPA遷移対策

- YouTubeはページ全体を再読み込みせずに動画を差し替えるため、`MutationObserver`、URL変化監視、`yt-navigate-finish` を併用した。
- 前動画のGeminiパネルが残ったまま次動画へ遷移すると、「パネルが開いている」と誤判定する問題があった。
- 動画IDごとにGemini入口クリック済み状態を持たせ、新しい動画では前動画のパネルをそのまま信用しないようにした。
- `yt-navigate-finish` 後に即時、1秒後、2.5秒後の再適用を入れた。

### 自動再生抑制

- `/watch` オープン時に `video.pause()` とプレイヤーボタン操作を併用して自動再生を止める処理を追加した。
- ユーザーが明示的に再生操作した場合は一定時間停止ガードを緩めるようにした。
- ログ上では `unexpected-playback-paused` と `user-playback-intent` を記録する。

### Gemini APIへのYouTube URL直接入力

- Gemini APIへYouTube URLを渡す方式を試した。
- サムネイルから直接要約できる利点はあるが、要約生成に約1分かかるケースがあり、動画ページを開いてYouTube標準Geminiパネルで自動要約する約10秒程度の経路より遅かった。
- 現行版ではURL直接入力を停止し、字幕テキスト要約へ特化する方針に変更した。

### 字幕テキスト経路

- BackgroundでYouTube字幕の取得を試み、取得できた字幕テキストだけをNative経由でGemini APIへ渡す構成にした。
- ログには `caption-fetch-failed` として `caption-empty` または `caption-tracks-not-found` が出る。
- 現状、字幕がある動画でも空として扱われるケースが残っている。

### デバッグログ

- popup内表示だけでは追跡が難しいため、content/background/native の主要イベントをログ化した。
- `browser.storage.local` に保持し、さらにNative側でJSONLファイルへミラー保存するようにした。
- ログ時刻はローカルタイム表記へ変更した。
- ミラーファイルのパス:
  - `~/Library/Containers/com.ikotera.YouYakuTube.Extension/Data/Library/Application Support/YouYakuTube/youyakutube-debug.jsonl`
- ログ削除ボタンは、storage とミラーファイルの両方を削除し、古い非同期ミラー書き込みが復活しないよう世代番号でガードする方式へ修正した。

## 得られた判断

- Safariだけで動的サイトを手動解析するのは限界がある。
- Chrome + Playwright/CDP はYouTubeのような動的サイトの状態記録に有効。
- ただし実装対象はSafari Web Extensionなので、Playwrightで得た知見をContent Scriptへ移植する形が現実的。
- YouTube標準Geminiパネル操作は、DOM変化に弱いが、現時点では最も高速な要約開始経路。
- サムネイル要約は字幕取得が安定するまで、成功率が限定される。

## 2026-07-16 セッション追記

### 拡張の3プロセス構成を整理
- `content`（ページ内 JS）/ `background`（SW の JS）/ `native`（Swift appex）の3層。経路は content→background→native。
- ログの `source` は発生層、`build` は記録時のタグ（JS ログは `bg-…`、native 自身のログは `native-…`）。`build` が bg でも source が content/native のことがある。

### ログ機能の改善と検証
- native 側イベント記録 `DebugLogStore.record()` を追加（`set-api-key` 等。API キーは非記録）。
- 追記は `FileHandle.seekToEndOfFile()` で末尾追記（先頭上書きでないことを確認）。`clear()` は世代番号でガードし、削除後の遅延ミラー書き込みの復活を防止。
- 5MB 超で末尾3MB へ切り詰めるローテーションを追加。popup にログパス表示を追加。
- `nativeBuild` を `native-20260716-0010` に更新し、`set-api-key` の native 行が新ビルドで出ることを実機ログで確認。

### Gemini API の公式確認（重要）
- YouTube 動画を URL だけで要約する正攻法は **安定版 `generateContent` に `file_data.fileUri`= YouTube URL** を渡す方式。
- **Interactions API は Beta**。Google は安定運用に `generateContent` を推奨。→ 現行 native の `interactions` 使用は T4 で `generateContent` へ戻す。
- 認証は `x-goog-api-key` ヘッダ。キーを URL クエリやログに残さない。

### 速度・レート制限の実測
- 純正パネル要約: 約10秒・API 不要。
- Gemini API URL 直接（動画理解）: 約60秒。約20回で **429 TooManyRequests**（無料枠は動画理解の枠が小さい）。→ URL 直接は標準経路から除外し、全 API 経路に 429 ガードを必須化する方針。

### 字幕取得の根本原因を外部一次情報で特定（PO Token）
- YouTube は web クライアントの字幕(timedtext)に **PO Token（Proof of Origin, BotGuard 生成）を必須化**。無いと 403 or 200空。Codex の `timedtext-empty`/`innertube-403`/`tlang 429` はこれで説明できる。
- PO は実ブラウザで生成・短命・visitorData/動画ID紐付き。Python 系は PO を突破しておらず、住宅IP＋（必要なら）bgutil 等の PO プロバイダに依存。
- 出典: [youtube-transcript-api](https://github.com/jdepoix/youtube-transcript-api) / [yt-dlp PO Token Guide](https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide)
- 結論: 本拡張は実 Safari 内＝有効な PO が既に存在する唯一の環境。raw fetch し直さず **DOM 文字起こしパネルの描画結果を再利用**するのが正解（詳細は OPEN_ISSUES #10）。

## 2026-07-16 セッション追記2（字幕取得ルートの潰し込み）

### 背景
- 目的は、サムネイルまたは動画ページから取得した字幕テキストをGeminiへ渡し、YouTube URL直接入力より軽く速いBYOK経路を作ることだった。
- 対象動画 `xjkZtUyIt7I` ではYouTube画面上に英語・日本語の字幕トラックが見えており、watch HTMLからも `captionTracks` が2件抽出できたため、「トラックは見えるのに本文だけ取れない」状態を切り分けた。
- 参考実装として `https://github.com/Kakulukian/youtube-transcript` も確認した。この実装は非公式APIに依存し、AndroidのInnerTube contextを先に試し、失敗時にwatch HTMLの `ytInitialPlayerResponse` から `captionTracks` を取り、`baseUrl` のXML/srv3字幕をパースする構造だった。今回の実装で試した経路とほぼ重なるため、参考にはなるが根本解決策ではなかった。

### 試した方策
- watch HTMLから `ytInitialPlayerResponse` を抽出し、`captions.playerCaptionsTracklistRenderer.captionTracks` を取得した。`ja` と `en` の2トラック、署名付き `baseUrl`、`isTranslatable: true` までは確認できた。
- `baseUrl` に対して `fmt=json3`、元URL、`fmt=srv3`、`fmt=vtt` を試した。`ja` と `en` の直接取得はいずれもHTTP `200` だが `responseLength: 0` だった。
- 署名付きURLだけでなく、最小構成の `/api/timedtext?v=<id>&lang=<lang>&fmt=...` も試したが、同じくHTTP `200` かつ本文空だった。
- 翻訳字幕として `tlang=ja` を付けた場合はHTTP `429` になった。これは字幕翻訳経路の連続試行やYouTube側制限に当たっている可能性がある。
- InnerTube `youtubei/v1/player` を、watch contextのWEB、fallbackのWEB、ANDROID、IOSで試した。すべてHTTP `403` だった。watch HTML由来のvisitor dataを付けたWEBでも改善しなかった。
- Backgroundからのfetchだけでなく、Content Scriptを経由したページ側fetchも実装した。Safariではbackground→contentの直接 `tabs.sendMessage` が不安定だったため、content側がbackgroundへpollするキュー方式を追加した。通信自体は成功したが、ページ側fetchでも字幕本文は空または`429`だった。
- DOM文字起こしフォールバックも試した。`...もっと見る` の展開、文字起こしボタン探索、パネル内セグメント抽出を行ったが、画面上の可視テキストに「字幕を利用できません」が出ており、`transcript-dom-empty` になった。

### 得られた判断
- `captionTracks` が見えることと、字幕本文を取得できることは別問題。`baseUrl` が存在しても `/api/timedtext` が空本文を返すケースがある。
- 参考ライブラリの主経路であるInnerTube Android contextとwatch HTML scrapingは、今回の環境ではすでに試した経路であり、`403`/空本文を突破しなかった。
- Safari Web Extensionのcontent/background通信問題は、content-poll方式で回避できた。ただし通信の安定化は字幕本文の取得失敗そのものを解決しない。
- 字幕取得は「成功したら速い」候補として残すが、MVPや通常操作の標準経路にしない方がよい。ユーザー向けには、字幕取得失敗時に黙ってGeminiのYouTube URL入力または純正Geminiパネルへ切り替える設計が現実的。
- `interactions-url` は遅いが動作するため、字幕が全滅するケースのAPIフォールバックとしては残す価値がある。ただし動画理解URL入力は約60秒・429リスクがあるため、キャッシュ、日次上限、Retry-After尊重なしに主経路へ戻さない。

## 2026-07-16 agent-browser 検証後のDOM取得フロー再設計

### 実ページで確認できた事実
- 説明欄を展開せず、`ytd-video-description-transcript-section-renderer button` を `click()` するだけで文字起こしパネルを開けた。クリック前後の `scrollY` は `0` のままだった。
- modern UI は `transcript-segment-view-model` と `ytwTranscriptSegmentViewModelTimestamp` を使用する。対象動画では221セグメントを取得できた。
- `yt-navigate-finish` 直後はURLの動画IDと `ytd-watch-flexy[video-id]` が一時的に不一致になり、`yt-page-data-updated` 後に一致した。
- `m.youtube.com` と Shorts にはdesktop watchと同じ文字起こしDOMがない。

### 実装した変更（Safari実機検証待ち）
- old/modern両方のsegment DOMを構造化抽出し、modern UIの可視テキストを `ytAttributedStringHost` から取得する。
- 説明欄展開、`scrollIntoView`、engagement panelの属性強制変更を廃止した。
- 字幕取得は動画ID単位のsingle-flightとし、SPA遷移時は `AbortController` で中断する。
- 600msのcontent-pollとbackgroundのpage-request queueを廃止した。
- 通常要約はcontentが1回取得した字幕だけを使用し、失敗後のDOM/timedtext/InnerTube再試行を行わない。ネットワーク系フォールバックは診断ベンチマークに限定した。
- 待機は常時pollではなく、取得試行中だけの `MutationObserver` と12秒タイムアウトに変更した。

## 2026-07-16 部分字幕・古いキャッシュ・Gemini 429の追加調査と修正

### スクリーンショット事象の原因
- 問題動画 `Uz3gJqdAJYE` は14分34秒で、Safari画面の文字起こしパネルには多数の行が見えていた。
- デバッグログでは旧取得フローが同じ動画から504行を取得した記録がある一方、新フローは2行を取得した時点で約350ms変化がないことだけを根拠に完成扱いしていた。
- 画面に表示された1行だけの要約は新しいGemini結果ではなく `cache-hit` だった。旧キャッシュキーに字幕本文や抽出バージョンがなく、2行から作られた不完全要約が24時間再利用されていた。
- したがって原因は「Geminiが長い字幕を1行へ要約した」ことではなく、部分DOMの早期確定と、その結果を区別できないキャッシュキーの組み合わせだった。

### 字幕完全性の修正
- `transcriptQuality()` を追加し、動画尺別の最小行数・最小文字数を満たすまで完成扱いしない。
- 45秒を超える動画では、最後の字幕時刻が動画尺の70%以上、または動画末尾45秒以内へ到達することを必須にした。
- 最低1.2秒の観測と800msの安定期間を設け、最大12秒まで `MutationObserver` で増分を待つ。
- 行が存在しても基準未達なら `transcript-partial-timeout` とし、字幕本文をbackground/Geminiへ渡さない。

### キャッシュの修正
- キャッシュスキーマを `caption-v2` へ更新した。
- キーへ字幕本文の決定的fingerprint（文字数と2系列32bit hash）を追加した。
- これにより旧キーの不完全要約は自然にmissし、同じ動画でも字幕内容や抽出結果が変われば再生成される。

### Gemini APIの実際の呼び出し方と修正
- 修正前は同じキャッシュキーだけ `inFlight` でまとめていたが、別動画の未キャッシュ要求は即時に並列送信され、全体のRPM制御はなかった。
- 5xxは初回を含め最大3 HTTP呼び出し（再試行2回）で、修正前の再試行間隔は1秒、2秒だった。これは低いRPM枠ではバーストになる。
- 修正後はnativeプロセス全体でFIFOを1本持ち、初回・再試行を含む全HTTP送信開始を最低65秒空ける。理論上の最大送信率は約0.92 request/分。
- 429時はHTTP `Retry-After` とGoogle RPCの `RetryInfo.retryDelay` の大きい方を採用し、どちらも無ければ65秒とする。次の要求は少なくともそのクールダウン後に送る。
- `gemini-request-enqueued`、`gemini-http-scheduled`、`gemini-http-dispatched`、`gemini-rate-limit`、`queueWaitMs` を追加し、待ち時間と実送信を区別できるようにした。
- QuotaFailureは `quotaMetric`、`quotaId`、`quotaValue`、`model`、`location` のみ保存する。APIキーとproject IDは保存しない。
- この制御はRPMの連打を防ぐもので、TPMやRPDの上限を増やすものではない。キャッシュヒットはGeminiを呼ばない。

### agent-browser再検証
- `agent-browser 0.31.2` が起動・遷移・DOM評価まで正常動作した。
- `puPqhv52_3Y`（28分01秒）で、説明欄を展開せず非表示の `Show transcript` ボタンを直接クリックできた。クリック前後とも `scrollY=0`。
- 2.5秒後にmodern transcript segmentを221件取得し、先頭 `0:00`、末尾 `27:58`、テキスト長30,539文字、動画尺カバー率99.8%だった。
- `Uz3gJqdAJYE` はagent-browserの未ログイン環境ではYouTubeプレイヤー自体が字幕なしと判定し、パネルは開くがsegmentは0件だった。Safariのログイン済み画面との差があるため、完全字幕の実取得はSafari実機受け入れ項目として残す。

### 静的・ビルド検証
- `node --check` で `content.js` と `background.js` の構文を確認した。
- macOS Debugを署名なしでビルドし、`** BUILD SUCCEEDED **` を確認した。
- 共有Swiftを含む `YouYakuTube Extension (iOS)` もiOS Simulator SDK向け・署名なしでビルド成功した。

## 2026-07-16 旧DOMの2行誤認とGemini 3.1 Flash Liteへの移行

### `Qh6jg3FymXY` が字幕ありでも失敗した原因

- Safariログでは旧形式 `ytd-transcript-segment-renderer` が192件、timestamp行も192件存在したが、抽出結果は2件だった。
- 当時の複合セレクタは `[class*='transcript-segment']` を含み、`style-scope ytd-transcript-segment-list-renderer` を持つ2個の外側ラッパーにも一致した。
- その後の「他候補を包含する外側要素だけ残す」処理により、本来の192行が全て捨てられ、2ラッパーだけが残った。
- semantic row tagを最優先し、それが0件の場合だけmodern host classへフォールバックするよう修正した。曖昧なclass部分一致は廃止した。
- パネル本文からの汎用抽出も常に比較し、構造化抽出より多い時刻付き行を得た場合は汎用結果を採用する。
- agent-browserで同じ構造を再現したところ、旧ロジック2件、新ロジック192件、パース結果192件（先頭0:00、末尾3:11）となった。

### モデルとレート制御

- 公式モデルページとchangelogで安定版コード `gemini-3.1-flash-lite` を確認し、background、popup、保存済み旧既定値の移行処理へ反映した。
- ユーザーのAI Studio画面に表示された当該プロジェクトの無料枠は15 RPM / 250K TPM / 500 RPDだった。この値はプロジェクト・ティア・時期で変わり得るため、実装上の選定根拠は今回の表示値とする。
- 15 RPMの理論間隔4秒に対し、20%の余裕を持つ5秒間隔、最大12 RPMへ変更した。初回と5xx再試行は同じFIFOを通る。
- 以前の429ログは `GenerateRequestsPerDayPerProjectPerModel-FreeTier` であり、RPMではなくRPD超過だった。`PerDay`を検出した場合は `daily-quota` と分類する。
- 日次上限到達後はモデル別の停止期限をUserDefaultsへ保存し、次の太平洋時間午前0時までHTTP送信を止める。UIにはリセット日時を表示する。
- 同じモデルの要求が既にFIFO待機中だった場合も、日次上限応答を即座に返してキューから除外し、リセット時刻まで待ち続けてUI側がタイムアウトする状態を防ぐ。
- 短期429は従来どおりHTTP `Retry-After` とRPC `retryDelay`を尊重する。

### エラー表示と検証

- `caption-unavailable` を専用表示にし、部分取得と字幕未検出をユーザー向けに分けた。
- default errorから内部のresponse keys表示を削除した。
- `node --check`（content/background/popup）、`git diff --check`、macOS Debug、iOS Simulator Debugが成功した。
- agent-browserの実YouTubeセッションは動画ページを開けた後にDOM評価コマンドが停止した。回帰DOM検証は成功しているが、ログイン済みSafariでの実動画受け入れ確認は引き続き必要。

公式参照: [Gemini 3.1 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite)、[Gemini API changelog](https://ai.google.dev/gemini-api/docs/changelog)、[Rate limits](https://ai.google.dev/gemini-api/docs/rate-limits)
