# YouYakuTube デバッグ試行履歴

最終更新: 2026-07-15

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
