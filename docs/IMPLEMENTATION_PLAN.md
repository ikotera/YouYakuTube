# YouYakuTube 現行実装

最終更新: 2026-07-17

## 目的

YouTube の動画ページで、ユーザーが利用できる文字起こしを高速かつ安定して取得し、日本語の要約へ変換する。ページ表示を遅くする常時監視や、画面スクロールを伴う探索は行わない。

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
- 字幕、タイトル、モデル、プロンプト、要約種別を含む fingerprint でキャッシュを分離する。
- 同じキャッシュキーの同時要求を一つの処理へ集約する。
- Safari の短いメッセージ応答時間を避けるため、長時間処理をジョブとして保持する。
- ログを `browser.storage.local` に保存し、ネイティブ側へまとめてミラーする。

### Native Handler

`Shared (Extension)/SafariWebExtensionHandler.swift`

- API キーを Keychain へ保存し、JavaScript 側へ返さない。
- Gemini の `generateContent` へ字幕テキストだけを送る。
- 初回送信と5xx再試行を同じ FIFO へ入れ、HTTP開始を最低5秒空ける。
- 429の待機情報を尊重し、日次上限超過後は次の太平洋時間午前0時まで同モデルを停止する。
- ログを JSONL へ保存し、サイズ上限を超えた場合は末尾を残して縮小する。

## 要約出力

通常要約は6〜10個、詳細要約は10〜15個の重要ポイントを目安とする。各項目は次を満たす。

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
- [x] 通常要約・詳細要約・時刻リンク・結語を表示する。
- [ ] macOS Safari と iOS Safari のリリース前回帰確認を継続する。
