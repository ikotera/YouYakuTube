# YouYakuTube iOS 版 Implementation Plan

最終更新: 2026-08-22

## 1. 目的

macOS Safari で安定している YouYakuTube の字幕取得・要約・表示機能を、iPhone および iPad の Safari Web Extension として提供する。

iOS 版で新しい要約方式を作るのではなく、次の共有資産を維持する。

- `Shared (Extension)/Resources/content.js`
- `Shared (Extension)/Resources/background.js`
- `Shared (Extension)/Resources/popup.html`
- `Shared (Extension)/Resources/popup.css`
- `Shared (Extension)/Resources/popup.js`
- `Shared (Extension)/SafariWebExtensionHandler.swift`

最優先事項は、iOS 向け UI の実装ではない。Apple Developer Program 加入前は iOS Simulator、加入後は実機を使い、iPhone・iPad の YouTube ページに完全な文字起こしを構成できる DOM が存在するかを段階的に確認することである。

## 2. 現在地

### 実装済み

- Xcode プロジェクトに iOS App と iOS Safari Web Extension のターゲットがある。
- iPhone と iPad の両方がターゲットに含まれている。
- Deployment Target は iOS 15.0 である。
- `manifest.json` は `www.youtube.com` と `m.youtube.com` の両方へ `content.js` を挿入する。
- JavaScript、CSS、フォント、Gemini 通信処理は macOS・iOS の共有リソースになっている。
- API キーは JavaScript 側へ保存せず、ネイティブ拡張の Keychain から利用する。
- Xcode 26.6／iOS Simulator 向けのローカル ad-hoc 署名 Debug ビルドは成功している。
- iOS App bundle へ Safari Web Extension、共有 JavaScript、manifest、FOT-Budo が埋め込まれることを確認済みである。
- iOS 18.6 Simulator へ iOS App をインストールし、Containing App の起動と案内画面表示を確認済みである。
- `scripts/ios-simulator.sh` で Simulator の build・install・launch を反復できる。
- debug mode 時に `m.youtube.com` の構造だけを記録する `mobile-page-probe` を追加済みである。
- iPhone Simulator のデスクトップサイト表示で、字幕取得、KeychainからのAPIキー読込、Gemini要約、タイムスタンプ付きパネル表示まで成功している。
- 初回表示ではデスクトップサイト経路のパネルがSafari下部ツールバーの背後まで伸び、結語の末尾が隠れる問題を確認した。iOS端末では字幕DOMの種別とは独立して `visualViewport` の実測範囲へパネルを配置する。

### 未対応・未検証

- `content.js` は `m.youtube.com` を検出すると `unsupported-mobile-dom` で字幕取得を終了する。
- iPhone 版 YouTube に、完全な文字起こし DOM が存在するか未確認である。
- `www.youtube.com` のデスクトップ表示を iPhone Safari で安定して利用できるか未確認である。
- Native Messaging、Keychain保存・読込、Gemini通信はiOS Simulatorで成功した。削除、再起動後の永続性、実機では未検証である。
- Manifest V3 の background が停止・再起動された場合に、処理中ジョブを復元できない。
- モバイル画面での要約パネル、時刻リンク、自動再生抑制を実機で未検証である。

### コード監査結果

| 優先度 | 対象 | 現状 | 実装判断 |
|---|---|---|---|
| P0 | mobile 字幕取得 | `m.youtube.com` は `unsupported-mobile-dom` で終了する | probe と fixture で完全字幕を確認するまで製品経路へ接続しない |
| P0 | background job | `jobs` と `inFlight` はメモリ上だけにある | Simulator で停止・復帰を再現し、fingerprint を使う永続状態へ移行する |
| P0 | 自動テスト | JavaScript／Swift の test target がない | Page Adapter 導入前に純粋関数と DOM fixture のテスト境界を作る |
| P1 | iOS パネル | `is-sheet` はあるが mobile 経路から未使用である | Safe Area、dynamic viewport、44pt タッチ領域を Simulator で確認する |
| P1 | Containing App | 機能拡張有効化の短い案内だけである | API キーとサイト権限を含むオンボーディングへ段階的に拡張する |
| P1 | 署名設定 | iOS App と Extension の Development Team が揃っていない | Simulator 期間はローカル ad-hoc 署名、加入後に両 target を同じ Team へ設定する |
| P2 | 最低 OS | Deployment Target は iOS 15.0 だが iOS 15 runtime がない | iOS 15 はコンパイル互換性のみ。Beta 前に最低対応 OS を再判断する |

現行 `content.js` は desktop selector、字幕完全性判定、画面 UI、自動再生制御を一つのファイルに持つ。Page Adapter 導入時もファイル分割自体を目的にせず、まず selector と navigation 差分だけを明示的な境界へ移し、macOS の安定経路を固定する。

### Simulator 観測記録: 2026-07-17

iPhone 16 Pro／iOS 18.6 Simulator、Safari 18.6、`m.youtube.com` で最初の `mobile-page-probe` を採取した。

| 観測 | 結果 | 判断 |
|---|---|---|
| Extension 注入 | `content` の probe と `background` の log mirror が動作 | Safari Extension の有効化と content → background のログ経路は成立 |
| 動画要素 | 19分19秒の動画を検出し、`readyState: 4` | mobile watch ページで `<video>` と動画 ID を取得可能 |
| 自動再生制御 | `initial-autoplay-paused` と別動画の `user-playback-intent` を記録 | 既存の再生制御は Simulator 上で少なくともイベントを認識 |
| 既知の mobile selector | 最初の probe で `ytm-watch: 1`、再 probe で `0`。その他の既知 `ytm-*` と transcript selector は `0` | SPA 再描画または現行 YouTube の別構造が疑われる |
| 文字起こし UI | 関連ボタン、panel、segment を検出できず | 完全字幕 DOM が存在しないとはまだ判定できない |

この結果は「字幕 DOM がない」という Gate C の証拠ではなく、「現在の静的 selector probe では文字起こし経路を発見できなかった」という一次結果である。次は Safari Web Inspector で watch ページの実ルート、説明 UI、開いた後の文字起こし UI、open shadow root の有無を調べ、必要なら構造だけを収集する第二段 probe を追加する。

同じ Simulator で「デスクトップ用Webサイトを表示」を選ぶと、既存のdesktop字幕経路で字幕取得、Gemini要約、タイムスタンプ付きパネル表示まで成功した。これはGate Bの有力な成立証拠である。ただし、固定動画群で字幕の完全性を確認するまでは暫定判定とする。

APIキー保存は当初 `errSecMissingEntitlement`（`-34018`）で失敗した。原因は `scripts/ios-simulator.sh` が署名を無効化し、Safari Extensionに `application-identifier` と `keychain-access-groups` のどちらも存在しなかったことである。Simulatorでもローカルad-hoc署名を行い、Extensionへ専用のKeychain access group entitlementを付与する構成へ修正した。修正版でAPIキーの保存・読込とGemini要約の成功を確認済みである。

## 3. 基本方針

```mermaid
flowchart TD
    A["Simulatorへ現行版を配備"] --> B["iPhone／iPad表示を調査"]
    B --> C{"Simulatorで完全な字幕DOM候補があるか"}
    C -- "はい／条件付き" --> D["Page Adapterとfixture test"]
    C -- "いいえ" --> E["iPhone対応の継続可否を再判断"]
    D --> F["SimulatorでNative・UI・回帰試験"]
    F --> G{"Simulator Gateを通過したか"}
    G -- "はい" --> H["Apple Developer Programへ加入"]
    G -- "いいえ" --> D
    H --> I["iPhone／iPad実機試験"]
    I --> J["TestFlight ベータ"]
```

macOS 版の安定性を壊さないため、iOS 固有のセレクターや処理を既存のデスクトップ経路へ直接混在させない。ページ差分を adapter 層へ分離し、字幕の完全性判定、要約処理、キャッシュ、プロンプト生成は共通化する。

Apple 公式資料では、Safari Web Extension は Apple Developer Program 加入前でも iOS Simulator でテストできるが、実機テストにはメンバー資格が必要とされている。したがって、有料加入は Simulator Gate の通過後に行う。

## 4. 成否を決める判断ゲート

### Gate A: 完全な字幕 DOM が利用できる

次のいずれかを満たす場合は、現在の DOM 字幕方式を継続する。

- `m.youtube.com` の文字起こしパネルから、動画全体の時刻と字幕を取得できる。
- iPhone Safari の `www.youtube.com` 表示から、デスクトップ版と同等の字幕 DOM を取得できる。
- 仮想リストであっても、ページ自体をスクロールせず、字幕パネル内部だけを安全に走査できる。

### Gate B: 条件付きで利用できる

例えば iPad または「デスクトップ用 Web サイトを表示」した場合だけ完全な字幕を取得できるケースである。

この場合は、次のいずれかを製品仕様として明示する。

- iPad のみ正式対応する。
- iPhone ではデスクトップ表示を利用条件にする。
- mobile UI はベータ対応として提供する。

Safari Extension が任意の端末で常にデスクトップ版 YouTube を強制できるとは仮定しない。実機でリダイレクト、User-Agent、YouTube 側の表示選択を確認してから決定する。

### Gate C: 完全な字幕 DOM が利用できない

動画に字幕表示があっても、DOM に現在表示中の数行しか存在しない、文字起こしパネル自体が提供されない、または取得操作がページを不安定にする場合である。

この場合は UI 実装を先行させず、プロジェクト方針を再判断する。

- DOM 字幕に限定したまま iOS 対応を見送る。
- iPad／デスクトップ表示だけをサポートする。
- サーバー側文字起こしなど、別の取得方式を新規設計する。

過去に不安定要因となった timedtext、InnerTube、YouTube URL の動画解析を、検証なしにフォールバックとして復活させない。

## 5. 想定リスク

| ID | リスク | 発生可能性 | 影響 | 対策 |
|---|---|---:|---:|---|
| R1 | mobile YouTube に完全な字幕 DOM がない | 高 | 致命的 | Phase 1A の Simulator 調査を最初に行い、加入後の実機で Gate A〜C を確定する |
| R2 | YouTube の mobile／desktop 振り分けが端末やアカウントで変わる | 高 | 高 | 複数端末、ログイン有無、日本語・英語 UI で比較する |
| R3 | 仮想リストにより字幕末尾まで DOM 化されない | 中 | 高 | 行数、末尾時刻、動画尺による完全性検査を維持する |
| R4 | MV3 background の停止で処理中ジョブが消える | 中 | 高 | ジョブ状態を `storage.local` へ保存し、再起動時に復元する |
| R5 | 再実行により Gemini を二重送信する | 中 | 高 | request ID、fingerprint、完了キャッシュで冪等性を確保する |
| R6 | Native Messaging 待機中に拡張プロセスが終了する | 中 | 高 | 実機でバックグラウンド遷移を試験し、失敗時の再開方式を実装する |
| R7 | Safari の表示領域変化でパネルが隠れる | 高 | 中 | Safe Area と `visualViewport` を使い、本文だけをスクロールさせる |
| R8 | タイムスタンプ移動が全画面再生や自動再生抑制と競合する | 中 | 中 | 明示的なタッチ操作を再生許可として扱い、端末別に回帰試験する |
| R9 | FOT-Budo が iOS bundle にあっても Web Font として描画されない | 低 | 低 | ビルド成果物、Network、Computed Style を確認し、システムフォントへ安全にフォールバックする |
| R10 | `storage.local` がキャッシュとログで肥大化する | 中 | 中 | キャッシュ件数上限、LRU 削除、ログ件数上限を設ける |
| R11 | YouTube アプリへ遷移して Safari Extension が動かない | 中 | 高 | Safari 内での利用を案内し、ユニバーサルリンクの挙動を実機確認する |
| R12 | iOS 15 から現行 iOS までの差が大きい | 中 | 中 | 最低対応版 Simulator と現行実機を分けて検証する |
| R13 | Web サイトアクセス権限が未許可でスクリプトが動かない | 中 | 中 | 初回起動アプリと README に権限設定手順を設ける |
| R14 | API キー設定がデバッグモード内にあり初回利用者が迷う | 高 | 中 | ベータ時は手順を明示し、一般公開前に初期設定導線を再検討する |

発生可能性と影響は、2026-07-17 時点の現行コードと macOS 版の検証結果に基づく推定である。iOS 実機で確認後に更新する。

## 6. 実装フェーズ

### Phase 0: ベースライン固定

目的は、iOS 対応作業による macOS 版の回帰を検出できる状態を作ることである。

- 現行 macOS 版の成功動画を固定テストコーパスとして記録する。
- 手動字幕、日本語自動字幕、英語自動字幕、長尺、字幕なしを含める。
- 字幕行数、文字数、末尾時刻、取得時間、Gemini 呼び出し回数を記録する。
- 現行コミットを iOS 開発開始点としてタグまたはリリースブランチで固定する。

完了条件:

- macOS 固定コーパスの要約がすべて成功する。
- 字幕なし動画で Gemini を呼ばない。
- SPA 遷移で前動画の字幕が混在しない。

### Phase 1A: Simulator 字幕 DOM feasibility probe

実装前に、iPhone／iPad Simulator と Safari Web Inspector で次を採取する。

- 最終 URL と hostname
- User-Agent
- watch ページを示す要素
- 動画 ID を保持する要素
- 文字起こしボタンのラベル、role、親要素
- 文字起こしパネルのルート
- 字幕1行の要素、時刻、本文
- パネルを開いた直後と末尾表示後の字幕行数
- ページと字幕パネルの scroll position
- YouTube の SPA 遷移イベント

対象表示:

1. iPhone Simulator Safari の通常表示
2. iPhone Simulator Safari のデスクトップ表示
3. iPad Simulator Safari の通常表示
4. ログアウト状態
5. 日本語 UI
6. 英語 UI

ログイン状態は Simulator で可能な範囲に留め、個人アカウントをテスト自動化へ保存しない。

対象動画は最低10本とし、次を含める。

- 手動字幕
- 自動生成字幕
- 複数言語字幕
- 30分以上の長尺
- 1分程度の短尺
- 字幕なし
- ニュース形式
- 技術解説形式
- 新旧字幕 DOM が確認済みの動画
- SPA 遷移後に開いた動画

成果物:

- DOM スナップショット
- 各動画の診断 JSON
- スクリーンショット
- `m.youtube.com`／`www.youtube.com` 比較表
- Gate A〜C の判定記録

Simulator Gate の完了条件:

- iPhone または iPad の少なくとも一つの表示で、完全字幕を構成できる DOM 候補がある。
- Safari Web Extension を有効化し、`youtube.com` で content script が動作する。
- background → native の疎通が確認できる。
- mobile DOM 未対応時に Gemini を呼ばず、安全に終了する。
- macOS 固定コーパスに回帰がない。

### Phase 1B: 有料加入後の実機 feasibility probe

Simulator Gate 通過後に Apple Developer Program へ加入し、同じ診断を実機で再実施する。

- iPhone Safari の通常表示とデスクトップ表示
- iPad Safari
- ログイン／ログアウト
- 実際の動画再生と全画面表示
- extension process の終了・復帰
- 画面ロック、回線切替、YouTube アプリ遷移

実機 Gate で Simulator と DOM またはプロセス寿命が異なる場合は、実機結果を製品仕様の判断根拠にする。

### Phase 2: Page Adapter の導入

`content.js` の字幕取得に、ページ種別ごとの adapter を導入する。

想定インターフェース:

```javascript
/**
 * YouTube の画面差分だけを吸収する。
 * 字幕の完全性判定と要約処理は adapter の外側で共通化する。
 */
const pageAdapter = {
    kind: "desktop" | "mobile" | "tablet-desktop",
    currentVideoId() {},
    renderedVideoId() {},
    findWatchTitle() {},
    findTranscriptButton() {},
    openTranscriptPanel() {},
    findTranscriptRoot() {},
    extractTranscriptRows() {},
    installNavigationListeners(callback) {},
};
```

設計規則:

- desktop adapter の既存挙動を変更しない。
- mobile selector を desktop selector の曖昧な候補へ混ぜない。
- 取得結果は共通の `{ timeText, seconds, text }` へ正規化する。
- 完全性判定を adapter 内へ重複実装しない。
- mobile DOM が未対応の場合は、明示的な理由を要約パネルへ表示する。
- ページ全体の `scrollIntoView()` は使用しない。

### Phase 3: 長時間ジョブの永続化

現在の `jobs` と `inFlight` は background のメモリ上にある。iOS 向けには、少なくともジョブの識別情報と状態を `storage.local` へ保存する。

状態遷移:

```mermaid
stateDiagram-v2
    [*] --> created
    created --> captionReady
    captionReady --> queued
    queued --> requesting
    requesting --> completed
    requesting --> retryableFailure
    retryableFailure --> queued
    requesting --> permanentFailure
    completed --> [*]
    permanentFailure --> [*]
```

保存候補:

- job ID
- request ID
- video ID
- URL
- 圧縮率
- transcript fingerprint
- prompt fingerprint
- model
- status
- createdAt／updatedAt
- retry count
- result cache key
- 最後のエラー種別

安全規則:

- API キーと完全な字幕本文をジョブメタデータへ保存しない。
- 同じ fingerprint の `requesting` または `completed` があれば二重送信しない。
- background 再起動後に状態不明の処理を即時再送しない。
- ネイティブ側の結果が確認できない場合は、ユーザーへ再試行可能な状態を表示する。

### Phase 4: iOS 向け要約パネル

iPhone ではページ上の小型ポップアップではなく、画面内に収まる sheet として扱う。

実装要件:

- `env(safe-area-inset-top)` と `env(safe-area-inset-bottom)` を考慮する。
- `visualViewport.height` の変化へ追従する。
- ヘッダーを固定し、要約本文だけをスクロールする。
- 主要タッチ領域は44ポイント相当以上を目安にする。
- 縦画面・横画面の両方で閉じる操作を常に表示する。
- Dynamic Type による拡大時も操作不能にならない。
- iPad では画面幅に応じて最大幅を設ける。
- YouTube の字幕パネル、共有 sheet、全画面プレイヤーより誤って背面に回らないようにする。
- `aria-label`、フォーカス順序、色のコントラストを確認する。

ヘッダー機能:

1. `YouYakuTube`
2. 圧縮率の指定と再生成
3. 戻る
4. コピー
5. 閉じる

### Phase 5: 再生制御

自動再生抑制と時刻リンクを、iOS のタッチ操作に合わせて検証・調整する。

- 最初の自動再生だけを停止する。
- `touchstart`、`pointerdown`、YouTube の再生ボタン操作をユーザー意思として扱う。
- 時刻リンクのタップはシークと再生を許可する明示操作として扱う。
- `video.currentTime` 更新後の `play()` が拒否された場合は、時刻だけ移動して再生ボタンを表示する。
- 全画面プレイヤーへの切り替え前後で要約パネルの状態を保持する。
- 戻る操作では、ページ履歴を一つ戻すと同時に要約パネルを閉じる。

### Phase 6: Native Messaging・Keychain・Gemini

Simulator で先行確認し、加入後の実機で確定する項目:

- API キー保存、上書き、読込、削除
- アプリ終了後と端末再起動後の Keychain 永続性
- content → background → native → background → content の往復
- Gemini 成功、400、401／403、429、5xx、タイムアウト
- 5秒以上の送信間隔
- Gemini 日次上限サーキットブレーカー
- Wi-Fiからモバイル回線への切り替え
- Safari のバックグラウンド移行と復帰
- 画面ロックと解除

API キーをログ、JavaScript storage、DOM、クラッシュレポートへ出さない。

### Phase 7: キャッシュとログ

Safari の `storage.local` 容量を考慮し、一般公開前に容量管理を追加する。

- 要約キャッシュへ最大件数を設定する。
- 最終アクセス時刻を使った LRU 削除を行う。
- 期限切れキャッシュを起動時または書込時に削除する。
- ログは現在の最大件数を維持し、デバッグモードがオフの場合は記録量を減らす。
- storage 使用量を診断画面へ表示する。
- 容量不足時も要約自体は失敗させず、キャッシュなしで継続する。

### Phase 8: オンボーディングと配布

iOS では App をインストールしただけでは Safari Extension が有効にならないため、Containing App に最低限の案内を設ける。

案内内容:

- Safari Extension を有効にする手順
- `youtube.com` への Web サイトアクセスを許可する手順
- Safari 内で YouTube を開く必要があること
- API キー設定手順
- 字幕が利用可能な動画だけを要約できること
- デバッグログの取得方法
- プライバシー説明

API キー欄をデバッグモードだけに表示する現行仕様は、初回利用者には分かりにくい。一般公開前に、次のどちらかを別途判断する。

- API キー未設定時だけ通常画面へ初期設定カードを出す。
- Containing App に初期設定画面を設け、App Group 経由でネイティブ拡張と共有する。

これは既存仕様を自動的に変更する項目ではなく、リリース前の製品判断事項とする。

## 7. 利用可能な検証ツール

| ツール | 用途 | 制限 |
|---|---|---|
| Xcode iOS Simulator | 画面サイズ、回転、最低対応 OS、基本的な Extension 動作 | 実機のメモリ制約、Keychain、回線、YouTube アプリ遷移を完全には再現しない |
| iPhone／iPad 実機 | 最終的な Safari Extension、再生、権限、プロセス寿命の確認 | Apple Developer Program 加入後に実施する |
| Safari Web Inspector | Simulator／実機 Safari の DOM、Console、Network、Computed Style の確認 | 実機では Mac 接続と端末の信頼、双方で Web Inspector 有効化が必要 |
| SafariDriver／Selenium | Safari のページ遷移、クリック、DOM 取得、回帰試験 | OS UI 全般の自動化には向かず、iOS Simulator と Extension の組合せは先に小さく実証する |
| Safari 26 以降の Web Extension 読込 | Extension を含む WebDriver E2E の候補 | Safari 26 で追加された機能であり、古い iOS／Safari の検証には利用できない |
| XCTest | Swift のレート制御、エラー分類、Keychain wrapper、JSON生成の単体試験 | Safari 内の Web Extension JavaScript API と Safari UI は直接試験できない |
| Xcode Console／Unified Logging | Native Extension の開始・終了、通信、エラー確認 | JavaScript とログ時刻を揃える仕組みが必要 |
| TestFlight | 複数端末、実利用環境、アップデート試験 | App Store Connect の準備とレビュー待ちが発生する |
| browser-agent | Chrome 上で YouTube DOM の変種、字幕構造、テスト動画を高速調査 | Safari Extension、WebKit、iOS のプロセス寿命や再生制御は検証できない |
| Chrome DevTools | YouTube のネットワーク・DOM変化を比較する対照実験 | Safari 固有問題の合否判定には使わない |

browser-agent は iOS Safari の代替テスト手段ではない。次の補助用途に限定する。

- テスト動画の選定
- YouTube の新旧字幕 DOM の発見
- 字幕完全性アルゴリズムの入力例収集
- DOM 変化の早期検知
- SafariDriver 用シナリオの原型作成

Safari 固有の合否は、SafariDriver、Simulator、実機のいずれかで確定する。

## 8. テスト戦略

```mermaid
flowchart LR
    A["純粋関数テスト<br>JS／Swift"] --> B["DOM fixture テスト"]
    B --> C["macOS Safari 回帰"]
    C --> D["iOS Simulator"]
    D --> E["SafariDriver E2E"]
    E --> F["iPhone／iPad 実機"]
    F --> G["TestFlight"]
```

### 8.1 純粋関数テスト

- 時刻文字列の秒変換
- 字幕行の正規化と重複除去
- 動画尺に対する完全性判定
- fingerprint とキャッシュキー
- Gemini エラー分類
- `Retry-After` 解釈
- レート制限キュー
- 要約 Markdown の時刻リンク変換

### 8.2 DOM fixture テスト

実機から採取した匿名化 DOM fixture を保存し、次をブラウザ非依存で確認する。

- desktop 旧字幕 DOM
- desktop 新字幕 DOM
- mobile 字幕 DOM
- 字幕なし
- 仮想リスト途中
- パネルが開く前
- SPA 遷移中
- タイトルと動画 ID が不一致

fixture には動画本文や個人情報を必要以上に残さない。

### 8.3 SafariDriver E2E

主要シナリオ:

1. watch ページを直接開く。
2. 自動再生が停止する。
3. 自動要約が開始する。
4. 字幕取得中、要約作成中の表示を確認する。
5. 設定した圧縮率の要約が表示される。
6. 圧縮率を変え、取得済み字幕から再生成する。
7. 時刻リンクから当該時点へ移動する。
8. コピーする。
9. SPA 遷移で別動画を開く。
10. 前動画の結果が混ざらないことを確認する。
11. 戻るボタンで前ページへ戻り、パネルが閉じる。
12. 字幕なし動画で Gemini を呼ばず終了する。

### 8.4 実機マトリクス

| 区分 | 最低構成 | 目的 |
|---|---|---|
| iPhone 小型画面 | 小型 iPhone 1台 | ヘッダー、縦画面、タッチ領域 |
| iPhone 現行サイズ | 現行世代 1台 | 通常利用、Safe Area、性能 |
| iPad | iPad 1台 | デスクトップ表示、Split View |
| 利用可能な最古 OS | iOS 17.2 Simulator | 現在インストール済みの最古 runtime での回帰 |
| 現行 OS | 実機 | リリース対象の最終確認 |

Deployment Target は iOS 15.0 だが、Xcode 26.6 で利用できる Simulator runtime は iOS 17 以降である。iOS 15 はコンパイル互換性までとし、実行保証を維持するかは Beta 前に再判断する。全端末を常時所有する必要はない。プロセス寿命・再生・権限・回線は現行実機を優先する。

### 8.5 障害注入

- Gemini API キー未設定
- 無効な API キー
- 機内モード
- 通信途中の回線切断
- 429 と `Retry-After`
- 5xx
- Safari のバックグラウンド移行
- 画面ロック
- background 再起動
- storage 容量不足
- 要約中の別動画への遷移
- 要約ボタンの連打

## 9. 診断設計

iOS では再現時の Console を後から回収できない場合があるため、一つの処理を追跡できる correlation ID を導入する。

各ログに含める候補:

- correlation ID
- job ID
- request ID
- video ID
- page adapter 種別
- hostname
- iOS／Safari バージョン
- 字幕行数、文字数、末尾時刻
- transcript status
- background の起動世代
- native request の開始・終了時刻
- Gemini の HTTP status とエラー種別

含めない情報:

- API キー
- Authorization header
- 完全な字幕本文
- 完全なプロンプト
- ユーザーを特定できる Cookie やアカウント情報

デバッグモードでは「診断データをコピー」を提供し、JSON として GitHub Issue や開発者へ共有できる形にする。

## 10. 性能目標

iOS 実機のベースライン採取後に絶対値を確定する。初期目標は次の通りとする。

- Extension が有効でも、非 watch ページでは字幕探索を開始しない。
- watch ページの読み込み中にページ全体をスクロールしない。
- 常時稼働の全 DOM `MutationObserver` や短周期 polling を追加しない。
- 字幕取得待機はイベント駆動を優先し、上限時間を設ける。
- 同一動画・同一設定の Gemini 呼び出しを重複させない。
- キャッシュヒット時は Gemini を呼ばない。
- macOS 版の字幕取得成功率と操作感を低下させない。

## 11. セキュリティ・プライバシー

- Web サイトアクセス権限は YouTube に限定する。
- API キーは Keychain に保存する。
- Gemini へ送信するのは、ユーザーが開いている動画の字幕、タイトル、要約指示に限定する。
- 字幕・タイトルをデバッグログへそのまま保存しない。
- 外部分析 SDK は導入しない。
- App Store の Privacy Nutrition Label とプライバシーポリシーを実装内容に合わせる。
- API キーを利用者自身が用意する方式であることを明記する。

## 12. リリース判定

### Beta 進行条件

- Gate A または Gate B が成立している。
- iOS 実機で Native Messaging、Keychain、Gemini が成功する。
- iPhone で要約パネルの全操作が可能である。
- background 復帰後に二重送信が起きない。
- 字幕なし・不完全字幕を Gemini へ送らない。

### 一般公開条件

- 固定した字幕対応動画30本が、サポート対象表示で30本すべて成功する。
- 字幕なし動画5本が5本すべて Gemini 呼び出し前に終了する。
- 不完全字幕を成功として扱うケースが0件である。
- SPA 遷移20回で字幕混在と二重 Gemini 呼び出しが0件である。
- background 移行・復帰試験10回で、永久に `pending` のまま残るジョブが0件である。
- 小型 iPhone、現行 iPhone、iPad で主要操作が画面外へ隠れない。
- 自動再生抑制が、ユーザーによる明示的な再生を妨げない。
- API キーが JavaScript storage、DOM、ログへ出ない。
- macOS 固定コーパスに回帰がない。

## 13. 中止・縮小条件

次のいずれかに該当する場合は、iPhone 正式対応を一旦中止または縮小する。

- YouTube mobile UI に完全な字幕を取得できる経路がない。
- デスクトップ表示が端末・アカウントごとに不安定で、利用条件として説明できない。
- 字幕を完全化するためにページ全体の反復スクロールが必要になる。
- Safari Extension の寿命内に Gemini 処理を安全に完了・再開できず、二重課金を防止できない。
- macOS 版の安定性を大きく損なう共通コード変更が必要になる。

この場合も、iPad 限定版、デスクトップ表示限定版、macOS 専用版は別々に評価する。

## 14. 推定スケジュール

Simulator 調査前の推定であり、Gate 判定後に更新する。

| 条件 | 推定 |
|---|---:|
| Phase 0〜1A: ベースラインと Simulator DOM 調査 | 2〜4日 |
| desktop と同等の字幕 DOM を利用可能 | 追加3〜7日で Beta |
| mobile 固有 DOM だが完全字幕を取得可能 | 追加1〜3週間で Beta |
| background ジョブ永続化と障害試験 | 3〜7日 |
| TestFlight と端末回帰 | 3〜7日 |
| 完全字幕 DOM が存在しない | 取得方式の再設計後に再見積り |

## 15. 最初に実施する作業

1. `scripts/ios-simulator.sh all` で iPhone Simulator へ配備する。
2. Safari Extension を有効にし、YouTube へのアクセスを許可する。
3. debug mode を有効にし、`mobile-page-probe` を採取する。
4. Native Messaging と Keychain の Simulator 疎通を確認する。
5. iPhone／iPad Simulator で固定テスト動画10本の mobile／desktop DOM を採取する。
6. DOM fixture と Page Adapter のテスト基盤を作る。
7. Simulator Gate と Gate A〜C を仮判定する。
8. Simulator Gate 通過後に Apple Developer Program へ加入する。
9. 実機で Gate A〜C を確定する。
10. 判定後にのみ mobile Page Adapter を製品経路へ接続する。

## 16. 公式資料

- [Apple: Creating a Safari web extension](https://developer.apple.com/documentation/safariservices/creating-a-safari-web-extension)
- [Apple: Updating a Safari web extension](https://developer.apple.com/documentation/safariservices/updating-a-safari-web-extension)
- [Apple: Assessing your Safari web extension's browser compatibility](https://developer.apple.com/documentation/safariservices/assessing-your-safari-web-extension-s-browser-compatibility)
- [Apple: Messaging between the app and JavaScript in a Safari web extension](https://developer.apple.com/documentation/safariservices/messaging-between-the-app-and-javascript-in-a-safari-web-extension)
- [Apple: Testing with WebDriver in Safari](https://developer.apple.com/documentation/webkit/testing-with-webdriver-in-safari)
- [Apple: Enable WebDriver on iOS and iPadOS](https://developer.apple.com/documentation/safari-developer-tools/ios-enabling-webdriver)
- [WebKit: WebDriver is Coming to Safari in iOS 13](https://webkit.org/blog/9395/webdriver-is-coming-to-safari-in-ios-13/)
- [WebKit: WebKit Features in Safari 26.0](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/)
