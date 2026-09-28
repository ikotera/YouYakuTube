# YouYakuTube ローカル配布版

`chrome-extension` は、Chromeへそのまま読み込める未パッケージ機能拡張です。macOSとWindowsで同じフォルダを使用します。

## 別のPCへの導入

1. このリポジトリを対象PCへcloneまたはpullする。
2. Chromeで `chrome://extensions` を開く。
3. 「デベロッパーモード」をオンにする。
4. 「パッケージ化されていない拡張機能を読み込む」を選ぶ。
5. この `release/chrome-extension` フォルダを指定する。
6. 更新時はリポジトリをpullし、拡張機能画面の再読み込みボタンを押す。

固定拡張IDは `pcmdploibdkffomopenpcajnincmajkl` です。全PCで同じIDになるため、Local Companionの許可元も共通化できます。

## Local Companion

機能拡張の画面表示と動画操作はこのフォルダだけで確認できます。要約APIの呼び出しとAPIキーの安全な保存には、対象PCへLocal Companionも登録する必要があります。

macOSの開発環境では、リポジトリのルートで次を実行します。

```bash
npm run build:companion
npm run install:companion:macos
```

現在、署名済みmacOS CompanionとWindows Companionの完成バイナリは同梱していません。Rust実行ファイルはOSとCPUアーキテクチャに依存するため、一般配布ではプラットフォーム別の署名済み成果物として追加する予定です。

## Windowsへの導入

現時点のWindows版は開発者向けです。Windows 10以降にGit、Chrome、Rust 1.88以降を用意し、RustのMicrosoft Visual C++（MSVC）ツールチェーンを使用します。必要に応じてVisual Studio C++ Build Toolsもインストールしてください。

PowerShellでリポジトリのルートへ移動し、Companionをビルドします。

```powershell
cargo build --release --manifest-path native/Cargo.toml --package youyaku-companion
```

続けて、次のPowerShellで実行ファイルの配置、Native Messagingホスト定義の生成、HKEY_CURRENT_USER（現在のユーザー）のレジストリ登録を行います。管理者権限は不要です。

```powershell
$AppDir = Join-Path $env:LOCALAPPDATA "YouYakuTube"
$BuiltExe = Resolve-Path "native\target\release\youyaku-companion.exe"
$InstalledExe = Join-Path $AppDir "youyaku-companion.exe"
$ManifestPath = Join-Path $AppDir "com.youyakutube.companion.json"

New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
Copy-Item $BuiltExe $InstalledExe -Force

$Manifest = @{
    name = "com.youyakutube.companion"
    description = "YouYakuTube Local Companion"
    path = $InstalledExe
    type = "stdio"
    allowed_origins = @(
        "chrome-extension://pcmdploibdkffomopenpcajnincmajkl/"
    )
} | ConvertTo-Json -Depth 3

[System.IO.File]::WriteAllText(
    $ManifestPath,
    $Manifest,
    [System.Text.UTF8Encoding]::new($false)
)

reg.exe add "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.youyakutube.companion" `
    /ve /t REG_SZ /d $ManifestPath /f
```

Chromeを再起動し、`chrome://extensions`で`release/chrome-extension`を読み込みます。拡張IDが`pcmdploibdkffomopenpcajnincmajkl`であることを確認し、設定画面でGemini APIキーを保存してください。

更新時はリポジトリをpullし、上記のビルドと登録を再実行してから機能拡張を再読み込みします。Windows実機での一連の導入は未検証です。問題が起きた場合は、Chromeの[Native Messaging公式仕様](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)にあるWindowsのレジストリ位置とエラー一覧を確認してください。

## 配布フォルダの再生成

共有ソースを変更したら、リポジトリのルートで次を実行し、生成差分もコミットします。

```bash
npm run release:chrome
```

開発用の `dist` は引き続きコミットしません。
