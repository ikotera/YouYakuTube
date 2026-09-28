# YouYakuTube 現行実装

最終更新: 2026-09-12（v1.0.2 / build 2）

## 目的

YouTube の動画ページで、ユーザーが利用できる文字起こしを高速かつ安定して取得し、日本語の要約へ変換する。字幕探索では画面スクロールを行わず、再生操作の監視も必要な要素・イベントに限定する。

## デスクトップ再生操作（2026-09-07）

- `content.js` の `playbackControls` が速度・音量・上下分割を管理する。操作は即座に `video` へ反映し、background 経由でYouTube自身の `setPlaybackRate` / `setVolume` / `mute` / `unMute` を呼び、内部設定と速度メニュー・音量スライダーも更新する。要約処理やGemini通信は介さない。
- 速度は0.1〜4倍、0.1倍刻み。音量は0〜100%、1%刻み。音量0はミュートし、増加操作で解除する。連続音量操作は直列化し、未送信分を最新値へまとめる。
- 速度・音量同期には既存の `scripting` 権限を使い、`browser.scripting.executeScript({world:"MAIN"})` でページ側の実行領域へ最小の関数を渡す。送信元拡張ID、タブ、最上位フレーム、YouTubeのURL、動画ID、数値範囲を検証する。ページへ渡す値は動画ID・許可した操作種別・数値のみ。非対応・同期失敗は表示し、別の動画や広告には適用しない。速度要求も直列化して未送信分を最新値へまとめ、応答に3秒の期限を設ける。
- `defaultPlaybackSpeed`（既定1）、`wheelPlaybackControls`（既定オン）、`splitPlayerView`（既定オン）を設定画面から保存する。既定速度の変更は開いている動画にも反映する。
- 横ホイールの右で速度増加、左で減少。縦ホイールの上で音量増加、下で減少。対象は動画・追加操作列のみとし、コメント、入力欄、要約、ズーム操作を妨げない。イベントの単位を正規化し、1回の変更間隔を最低120msに制限する。
- 固定動画の高さはウィンドウ幅と動画の縦横比から計算し、検索ヘッダーを除く表示領域全体まで許容する。メタデータ取得前は16:9とし、取得後・動画寸法変更・ウィンドウ変更時に再計算する。従来の半分制限は廃止し、コメント領域の最低高さを確保しない。プレーヤーを固定し、元の `#columns` を残りのスクロール領域にする。動画要素は移動・複製せず、全画面・シアター表示との切り替え時にも元の要素を使う。
- ページ遷移時に監視・タイマー・固定表示を解除する。動画要素の差し替えと広告終了後に再適用する。初期描画の探索は有限回、継続監視は watch 配下のメディア追加／削除、プレーヤーの広告クラス、表示モードに限定する。
- 固定対象は `#movie_player` 単独でなく、それを包む `ytd-player` とする。通常表示でクリップ領域がコメント側へ残る構造を避け、ホストと映像の寸法を一致させる。ホストがない構造ではプレーヤー自身を固定し、解除時・ページ遷移時には専用クラスを取り除く。
- v1.0.2ではホストの固定だけではSafariの黒画面が直らなかった報告を受け、固定前にYouTubeのシアター切替ボタンを使う方式へ変更。`theater` 属性だけでなくプレーヤーが `#columns` の外へ移ったことを確認し、それまで固定CSSは適用しない。待機は最大2.5秒、失敗時は非固定のままエラー表示する。自動変更した同じ動画だけ解除時に通常表示へ戻し、ユーザーが選んだ通常表示を自動でシアターへ戻すことはしない。
- iOSとモバイルページは対象外。全画面、ピクチャーインピクチャー、小さいウィンドウでは固定表示を一時解除する。

操作の参考: [Enhancer for YouTube 作者の機能説明](https://www.mrfdev.com/enhancer-for-youtube)。速度・音量の標準プロパティは [MDN playbackRate](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/playbackRate)、[MDN volume](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/volume) を参照。

## 採用している単一経路

```mermaid
flowchart TD
    A["YouTube watch ページ"] --> B["文字起こしボタンを直接クリック"]
    B --> C["旧・新字幕 DOM を抽出"]
    C --> D{"字幕の完全性を満たすか"}
    D -- "いいえ" --> E["caption-unavailable"]
    D -- "はい" --> F["キャッシュ・同時要求を確認"]
    F --> G["Gemini generateContent"]
    G --> H["要約パネルへ表示"]
```

### Content Script

`Shared (Extension)/Resources/content.js`

- YouTube の `yt-navigate-start`、`yt-navigate-finish`、`yt-page-data-updated` を使って SPA 遷移へ追従する。
- URL の動画 ID と `ytd-watch-flexy[video-id]` が一致した後だけ要約ボタンを挿入する。
- 説明欄を開かず、文字起こしボタンの `click()` を直接呼ぶ。
- `scrollIntoView()` や全 DOM の常時 `MutationObserver` は使わない。
- 旧 `ytd-transcript-segment-renderer` と新 `transcript-segment-view-model` を別々に扱う。
- 構造化抽出とパネル本文抽出を比較し、時刻付き行が多い方を採用する。
- 動画尺、行数、文字数、末尾時刻、安定時間から部分字幕を除外する。
- 冒頭広告中は字幕パネルを操作せず、本編プレーヤーの安定後に取得を開始する。
- 同じ動画の再要約では、動画IDに結び付けた取得済み字幕を再利用する。
- 自動要約、自動再生抑制、要約パネル、時刻リンクを担当する。

### Background

`Shared (Extension)/Resources/background.js`

- content から字幕が渡された要求だけを受け付ける。
- 字幕、タイトル、モデル、プロンプト、圧縮率を含む fingerprint でキャッシュを分離する。
- 字幕の時刻タグと空白を除いた Unicode 文字数から要約の目標文字数を求める。
- 目標文字数に連動して重要ポイント数も増減させる。
- 同じキャッシュキーの同時要求を一つの処理へ集約する。
- Safari の短いメッセージ応答時間を避けるため、長時間処理をジョブとして保持する。
- ログを `browser.storage.local` に保存し、ネイティブ側へまとめてミラーする。
- 診断ログ保存は要約から分離し、保存停止や保存エラーで要約ジョブを止めない。
- content側の設定読込は5秒、各要約メッセージは15秒、ジョブ待機全体は8分で打ち切る。タイムアウトを接続不能と断定せず応答待ち失敗として表示し、ボタンを復帰する。送信済み処理の取消しを意味しないため自動再送はしない。
- background側の設定読込は15秒、native応答待ちは7分30秒、キャッシュ読込・保存は各5秒で打ち切る。native無応答時も同時実行表を解放する。キャッシュ保存が失敗しても生成済みの要約は表示する。

### Native Handler

`Shared (Extension)/SafariWebExtensionHandler.swift`

- API キーを Keychain へ保存し、JavaScript 側へ返さない。
- Gemini の `generateContent` へ字幕テキストだけを送る。
- 初回送信と5xx再試行を同じ FIFO へ入れ、HTTP開始を最低5秒空ける。
- 429の待機情報を尊重し、日次上限超過後は次の太平洋時間午前0時まで同モデルを停止する。
- ログを JSONL へ保存し、サイズ上限を超えた場合は末尾を残して縮小する。

## 要約出力

詳細要約と通常要約の2種類は廃止し、ユーザーが2〜100倍の圧縮率を指定する。圧縮率は次の意味である。

```text
圧縮率 = 時刻タグと空白を除いた字幕本文の文字数 / 要約本文の目標文字数
```

- 既定値は5倍（要約を字幕の約1/5にする目標）とし、GUIでは1倍刻みで指定する。
- 目標文字数に対する必須範囲は±10%とする。出力前に文字数を概算し、範囲外なら内容を内部調整するよう明示する。ただし Gemini は確率的に出力するため厳密値は保証しない。
- 構造を保つため最低300文字、出力過多を避けるため最大20,000文字に調整する。
- 重要ポイント数は目標文字数約300文字に1個を中心とし、3〜40個の範囲で自動調整する。
- GUI の圧縮率を変更して「再生成」すると、取得済み字幕を再利用し、指定した比率で新要約を作る。

文字数比は GUI 上の分かりやすい目標値であり、Gemini 内部のトークン数とは異なる。Google は入力トークンを厳密に数える `countTokens` API を提供するが、YouYakuTube では圧縮率表示のために API 呼び出しを1回追加せず、ローカルの Unicode 文字数を使う。

- [Google: Understand and count tokens](https://ai.google.dev/gemini-api/docs/tokens)
- [Google: Gemini 3.1 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite)

各項目は次を満たす。

- 代表的な動画時刻を持つ。
- 断片的な単語ではなく、背景・概念・因果関係が単独で理解できる文章にする。
- 「視聴すべき箇所」を独立セクションへ分けず、重要ポイントへ統合する。
- 結語は動画タイトルが示す問いまたはテーマへの答えを一文で示す。

## 保存先

| データ | 保存先 |
|---|---|
| API キー | Keychain |
| モデル・プロンプト・画面設定 | `browser.storage.local` |
| 要約キャッシュ | `browser.storage.local` |
| 表示用デバッグログ | `browser.storage.local` |
| 永続デバッグログ | Extension コンテナ内 `Application Support/YouYakuTube/youyakutube-debug.jsonl` |

## 削除した旧経路

2026-07-16 の安定化時点で、次のコードを削除した。

- 一覧・関連動画サムネイルへの要約ボタン挿入
- `ytInitialPlayerResponse` からの字幕トラック抽出
- timedtext、srv3、VTT、json3 の直接取得
- InnerTube クライアントの切り替え
- Gemini Interactions API と YouTube URL 動画解析
- YouTube 内蔵 Gemini パネルの自動操作
- 字幕失敗後の多段フォールバック
- 全 DOM の常時監視、URLの定期監視、resize監視
- 旧経路専用の Playwright DOM プローブ

これらは、空レスポンス、403、429、DOM誤操作、ページ負荷、重複送信の原因になり、現行の DOM 字幕経路から参照されていなかった。

## 完了条件

- [x] 動画ページから自動要約できる。
- [x] 要約中の処理名をボタンへ表示する。
- [x] ページを上下に動かさず字幕を取得する。
- [x] 部分字幕を Gemini へ送らない。
- [x] 旧形式と新形式の字幕 DOM を扱う。
- [x] 自動再生抑制後にユーザーの再生操作を妨げない。
- [x] API キーを JavaScript やログへ出さない。
- [x] Gemini 送信を最大12 RPM相当へ抑える。
- [x] 字幕量に連動する圧縮率指定、時刻リンク、結語を表示する。
- [x] 実際に使用する既定プロンプトを設定 GUI に表示する。
- [ ] macOS Safari と iOS Safari のリリース前回帰確認を継続する。
