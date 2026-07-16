# YouYakuTube 残課題

最終更新: 2026-07-16

## 1. 字幕からのサムネイル要約が機能していない

### 症状

字幕がある動画でも、サムネイル上のYouYakuボタンから要約すると次のようなログになり、要約が作られない。

```text
caption-fetch-failed
reason: caption-empty
```

または:

```text
caption-fetch-failed
reason: caption-tracks-not-found
```

### 現在の実装意図

- サムネイルから動画IDを抽出する。
- Backgroundが字幕トラックまたは字幕本文を取得する。
- 字幕テキストをNativeへ渡す。
- NativeがGemini APIへ字幕テキストを送って要約する。
- YouTube URLをGemini APIへ直接渡す方式は、遅いため現行版では停止する。

### 調査ポイント

- YouTubeページ上に存在する字幕トラック情報の取得元。
- ホーム/検索結果/関連動画など、一覧ページから字幕情報を取れるのか。
- `/watch` を開かないと字幕トラック情報が生成されないのか。
- `caption-empty` が、トラックURL取得失敗なのか、取得した本文のパース失敗なのか、言語選択ミスなのか。
- 自動生成字幕、手動字幕、日本語字幕、英語字幕で差があるか。

## 2. 字幕取得失敗時のUX

### 症状

`caption-unavailable` 専用表示は実装済み。文字起こしパネルを検出したが完全取得できなかった場合と、字幕自体を検出できなかった場合を簡潔に分ける。今後は失敗理由ごとの自動フォールバック要否を検討する。

### 方針案

- 失敗理由を内部ログでは詳細化する。
- ユーザー表示は簡潔にする。
- 例: 「この動画では字幕テキストを取得できませんでした。動画ページではGeminiパネル要約を利用できます。」

## 3. Geminiパネル自動要約の重複クリック

### 現状

`dev-20260715-2230` では自動要約は安定しているが、一部ログでは同じ動画IDに対して `youtube-gemini-open-click` が複数回出る。

### リスク

- YouTube側のUI状態によっては、パネルを閉じる、再オープンする、余計な操作になる可能性がある。

### 方針案

- `youtube-gemini-open-click` 後、一定時間は同一動画への入口クリックを抑制する。
- パネル内に要約チップが見える場合は再クリックしない。
- `youtube-gemini-open-click` の回数、`youtube-gemini-summary-click` までの秒数をログで計測する。

## 4. 自動再生抑制とユーザー操作の境界

### 現状

`unexpected-playback-paused` と `user-playback-intent` で追跡している。

### リスク

- ユーザーが再生したい場面で停止ガードが働く。
- SPA遷移直後のYouTube側自動再生とユーザー操作の判定が近接する。

### 方針案

- 再生ボタン、動画本体、キーボード操作を区別してログに残す。
- ユーザー操作後の猶予時間を設定化する。

## 5. ログの運用

### 現状

ログ削除は修正済み。ミラーファイルもAI Agentが直接参照できる。

### 残る改善

- ポップアップにミラーファイルパスを明示表示する。
- `debugStatus` にログファイルサイズ、最終更新時刻、保存件数を含める。
- 重要イベントだけを絞る表示モードを追加する。

## 6. iOSでの検証

### 現状

主にmacOS Safariで検証している。

### 確認項目

- iOS SafariでYouYakuボタンが44pt以上で押せること。
- `m.youtube.com` と `www.youtube.com` の両方でサムネイル検出が動くこと。
- YouTube標準GeminiパネルがiOS Safariで同じDOM構造を持つか。
- Native Messaging、Keychain、ログミラー保存がiOS Extensionでも期待通り動くか。

## 7. 受け入れ条件の更新

### 現行の受け入れ条件

- ログ削除がstorageとミラーファイルの両方で機能する。
- 動画ページを開くとGeminiパネルが自動表示される。
- 「動画を要約して」が自動クリックされる。
- 追質問チップを自動クリックしない。
- サムネイル要約は字幕取得できる動画で15秒以内に表示される。

### 未達

- サムネイル要約は字幕あり動画でも `caption-empty` が出ており未達。

---

## 8. 2026-07-16 追記（方針 v2 と現状）

### 実測で確定した方針（3経路）
- **① 純正パネル自動化＝主経路**: 約10秒・API不要で安定寄り。堅牢化対象（本ファイル #3, #4）。
- **② 動画ページで字幕→Gemini API テキスト要約＝確実な BYOK 経路**: `generateContent` のテキスト要約を使う（動画理解ではない）。未実装。
- **③ サムネから裏技的に字幕取得＝R&D**: background fetch→`ytInitialPlayerResponse` / InnerTube `youtubei/v1/player`。成功保証なし。
- URL 直接入力（動画理解）は **約60秒＋約20回で 429（無料枠）** のため標準経路から除外。

### 完了
- ログ機能の3改善（native ログ・5MB ローテーション・popup パス表示）を実装し、`set-api-key` の native 行で稼働確認済み。

### 未解決・要対応
- **T4（解決）**: 通常経路は `generateContent` + 公式安定版コード `gemini-3.1-flash-lite` を使用する。旧既定値を保存済みの場合も自動移行する。ヘッダは `x-goog-api-key`。
- **字幕 `caption-empty`**: 一覧ページからは `captionTracks` が原理的に取りにくい（/watch でのみ安定取得）。`timedtext` は pot トークン要求で空になる場合あり。→ ② は /watch のページ文脈で取得、③ は R&D。
- **429 ガード（全 API 経路に必須）**: 同時1件・最小送信間隔・`Retry-After` 尊重・**日次上限ガード**・強キャッシュ。無料枠での連打 429 を防ぐ。
- **モデル名の実在確認（解決）**: 公式モデルページとchangelogで `gemini-3.1-flash-lite` の安定版コードを確認した。

### 今後の検討事項
- ③ の「非表示ウインドウ」は Safari では非現実的（offscreen 非対応・window 可視・/watch は iframe 不可）。ウインドウ無しの background fetch / InnerTube、ホバー先読みで代替。
- iOS 検証（本ファイル #6）。純正パネルの iOS DOM 差、44pt タップ、`m.youtube.com`。
- ログ: 重要イベント絞り込み表示、ファイルサイズ/最終更新の debugStatus 表示。

---

## 9. 2026-07-16 追記2（字幕取得ルートはR&Dへ格下げ）

### 実測で分かったこと
- `/watch` のHTMLからは `ja` / `en` の `captionTracks` と署名付き `baseUrl` を取得できる。
- しかし `baseUrl` への直接fetchは `fmt=json3` / 元URL / `fmt=srv3` / `fmt=vtt` の全てでHTTP `200` かつ本文空になる。
- `tlang=ja` の翻訳字幕取得はHTTP `429` になる。
- InnerTube `youtubei/v1/player` はWEB、ANDROID、IOSの各contextでHTTP `403` になる。
- Content Scriptからページ文脈でfetchしても、Background fetchと同じく本文空または`429`になる。
- DOM文字起こしパネルは対象動画で「字幕を利用できません」となり、`transcript-dom-empty` になる。

### 参考実装の評価
- `Kakulukian/youtube-transcript` は非公式APIに依存し、Android InnerTube → watch HTML scraping → `captionTracks[].baseUrl` → XML/srv3パースという構造だった。
- このセッションの実装は同じ主要経路をすでに試している。よって、同ライブラリはパースやエラー分類の参考にはなるが、今回の `403` / 空本文 / `429` を解決する根拠にはならない。

### 方針変更
- 字幕取得は「標準経路」ではなく **成功時だけ使うR&D/高速化候補** とする。
- 通常UXでは、字幕取得に失敗したら `caption-unavailable` だけで止めず、純正Geminiパネル自動化またはGemini URL入力へ切り替える。
- Gemini URL入力は遅く429リスクがあるため、主経路ではなく **明示的なAPIフォールバック** とする。必須条件は、同時1件、強キャッシュ、Retry-After尊重、日次上限、ユーザーへの切替表示。

### 要対応
- [ ] 通常のサムネイル要約で、字幕取得失敗時に「字幕取得できないためURL解析に切り替えました」と表示してフォールバックする。
- [ ] ベンチマークでは字幕失敗とURLフォールバックを別タスクとして記録し、字幕経路の失敗理由を残す。
- [ ] `caption-empty` を単一理由に潰さず、`timedtext-empty`、`timedtext-429`、`innertube-403`、`transcript-dom-empty` などに分けてUI/ログで扱う。
- [ ] 字幕取得試行回数を減らす。`tlang` の連打は429を誘発しやすいため、診断モード以外では抑制する。

---

## 10. 2026-07-16 精査3（字幕取得の根本原因＝PO Token と結論）

### 根本原因（外部一次情報で確定）
- YouTube は **web クライアントの字幕(timedtext)リクエストに PO Token（Proof of Origin）を必須化**。無いと **HTTP 403 または 200＋空本文**、または IP/アカウントブロック。→ Codex の `timedtext-empty`(200空) / `innertube-403` / `tlang` 429 はこの症状。
- PO Token は **BotGuard（Web 用）が実ブラウザ内で生成**、visitorData/動画IDに紐付き、短命(~12h)、プラットフォーム間流用不可。
- Python の `youtube-transcript-api` は PO を突破していない。**未フラグの住宅IPから web 内部APIを叩くだけ**で、近年 `RequestBlocked`/`IpBlocked` 多発・住宅プロキシ必須・cookie 認証は破損。サーバ型は `bgutil`（ヘッドレスで BotGuard 実行）等の PO プロバイダが別途必要。
- 出典: [youtube-transcript-api](https://github.com/jdepoix/youtube-transcript-api) / [yt-dlp PO Token Guide](https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide)

### 逆転ポイント（本拡張の優位）
- 本拡張は **ユーザーの実 Safari 内**で動く＝**有効な PO Token が既に存在する唯一の環境**（YouTube ページが BotGuard 実行済み）。
- よって **raw な timedtext/InnerTube を fetch し直さず、YouTube 自身が描画した字幕を再利用**するのが正解。

### 結論（字幕取得の方式判断）
- **主方式 = DOM 文字起こしパネル読み取り**（「文字起こしを表示」を開き、描画された transcript セグメントを取得）。PO 不要・403/空回避。/watch 上限定＝トラック②。
- **撤退**: timedtext `baseUrl` 直 fetch（200空）、InnerTube `youtubei/v1/player`（403）。拡張からの PO 付与は最終手段のみ。
- **③（一覧から動画を開かず字幕）は原理的にほぼ不可**（PO は実 watch/BotGuard 必須、Safari は隠しウインドウ不可）。現実解は「動画を開いて ②/①」。③ は据え置き。

### 要対応（②の再実装・再検証）
- [ ] DOM 文字起こしパネルを堅牢に開く: 「…もっと見る」→「文字起こしを表示」/ "Show transcript" の i18n ラベル対応、描画待ち、仮想リスト対応、言語メニュー、タイムスタンプ除去。
- [ ] **文字起こしがあると確認済みの複数動画**で再検証（Codex の `transcript-dom-empty` が「本当に無い」か「開閉未成熟」かを切り分け）。
- [ ] 取得テキスト → `generateContent`(テキスト要約) → 表示。字幕なし時は ①純正パネル or 明示的な URL API フォールバック。

### 2026-07-16 再実装後の実測（重要な構造的発見）
- 再実装（DOM 最優先・generateContent・タイムアウト12s・build bg-20260716-1200）を投入。
- **一覧サムネから起動すると `caption-dom-first-failed: content-poll-timeout` → `caption-empty`**。原因は明確: **DOM 文字起こしは「その動画の watch ページが開いている時」だけ取得可能**。一覧では watch ページが無いため取得不能（③と同じ壁）。
- さらに **watch ページに YouYaku 起動ボタンが無い**ため、②を正しい条件（watch 上）で起動する手段が欠落している。
- 結論: **「動画を開かずにサムネから要約」は全方式で不可**（②=watch必要 / ①=watch必要 / URL-API=遅い+429 / timedtext=PO）。
- 次の実装: **watch ページに「この動画を要約」トリガー（ボタン or popup アクション）を追加** → その場で DOM 文字起こし取得 → generateContent。サムネボタンは「動画を開いて自動要約」に役割変更する。

---

## 11. 2026-07-16 部分字幕要約とGeminiレート超過への対応

### 今回解消した問題
- [x] 数行だけ描画された段階で字幕を完成扱いしていた問題。動画尺・行数・文字数・末尾時刻・安定時間を組み合わせた完全性判定へ変更した。
- [x] 不完全字幕から作った旧要約が `cache-hit` で残り続ける問題。`caption-v2` と字幕fingerprintをキャッシュキーへ追加した。
- [x] 別動画の要約や5xx再試行が短時間に並列・連続送信される問題。native全体のFIFOと65秒のHTTP開始間隔を実装した。
- [x] 429の待機情報が本文依存だった問題。HTTP `Retry-After` とRPC `retryDelay` の両方を読み、クールダウンへ反映する。
- [x] 429の種類を識別できない問題。秘密情報を除外したquota metric/id/value/dimensionsをログへ追加した。

### 現在のAPI送信上限
- キャッシュmiss時だけGemini APIを使う。キャッシュhitは0回。
- 初回送信、別動画の送信、5xx再試行を区別せず、全HTTP送信開始を最低5秒空ける。最大は12 request/分で、15 RPMに20%の余裕を持たせる。
- 1要約は通常1回、5xxが続く場合は最大3回のHTTP呼び出し。ただし各回の間隔も最低5秒。
- 同一の動画・設定・字幕fingerprintの同時要求は既存の `inFlight` に合流する。
- 短期429後は返された待機時間または5秒の長い方を待つ。RPD超過後は次の太平洋時間午前0時まで送信しない。

### 残課題
- [ ] Safari実機の問題動画 `Uz3gJqdAJYE` で、2行時点では送信されず、最終的に完全字幕を取得できることを確認する。
- [ ] Safariで成功動画、字幕なし動画、問題動画、SPA連続遷移を順に試し、スクロール量が0のままか確認する。
- [ ] `gemini-http-dispatched` の時刻差が5秒以上であること、短期429後の `cooldownSeconds` が反映されることを実ログで確認する。
- [x] RPD超過後のローカルガードを追加した。TPMの事前推定とRPD到達前のローカルカウンタは未実装。
- [ ] agent-browserは未ログインYouTubeとSafariのログイン済みYouTubeで字幕可否が異なる場合がある。認証状態差を含む自動受け入れ手順を整備する。

---

## 12. 2026-07-16 旧DOM誤認・Gemini 3.1 Flash Lite・日次上限

### 解消した問題

- [x] `Qh6jg3FymXY` の旧DOMで192字幕行を2個の外側ラッパーとして誤認していた。曖昧な `[class*='transcript-segment']` を削除し、`ytd-transcript-segment-renderer` 等のsemantic rowを優先した。
- [x] 非表示の古いtranscript panelがmodern hostとして残る場合を除外した。
- [x] 構造化抽出が部分的な場合、panel `innerText` からの時刻付き抽出と比較して行数が多い方を採用する。
- [x] `caption-unavailable` 専用メッセージを追加し、内部のresponse keysをUIへ漏らさない。
- [x] 既定モデルを `gemini-3.1-flash-lite` へ変更し、保存済みの旧既定 `gemini-3.5-flash` も移行する。
- [x] 当該プロジェクトの15 RPMに合わせ、HTTP開始間隔を5秒（最大12 RPM）へ調整した。
- [x] `PerDay` QuotaFailureを `daily-quota` として分類し、太平洋時間の次の午前0時までモデル別に永続ブロックする。

### 残課題

- [ ] Safari実機で `Qh6jg3FymXY` の192行相当が取得され、完全性判定を通って要約されることを確認する。
- [ ] Safari実機ログで連続HTTP開始が5秒以上離れることを確認する。
- [ ] 250K TPMの事前推定・抑制は未実装。現状はサーバーの429と `Retry-After` に従う。
- [ ] RPDは超過後の無駄な再送を止めるが、ローカルで成功回数を数えて上限到達を事前予告する機能は未実装。

### 検証

- agent-browserの回帰DOMで旧ロジック2行、新ロジック192行、解析結果192行を確認した。
- 実YouTubeへのagent-browser接続はページを開けたが、その後のDOM評価が応答しなかったため、ログイン済みSafariでの実ページ確認を残した。
- `node --check`、`git diff --check`、macOS Debug、iOS Simulator Debugはいずれも成功した。
