# プロジェクト運用規約

- コードを修正してユーザーへ渡す変更単位ごとに製品バージョンを上げる。通常の不具合修正はパッチ番号を上げる（例: 1.0.2 → 1.0.3）。同じ修正の途中の編集ごとに上げる必要はない。
- `Shared (Extension)/Resources/manifest.json` の `version`、`package.json`、`native/Cargo.toml` のworkspace version、Xcodeプロジェクト全ターゲット・全構成の `MARKETING_VERSION`、設定画面の初期表示、READMEの現行版を一致させる。`CURRENT_PROJECT_VERSION` も増やす。内部のdev/bg番号だけの更新では代用しない。
- `node tools/test-version.js` でバージョン整合性を確認する。
- Chromeによる検証とSafari実機での確認は区別して報告する。Chromeでの成功だけでSafari固有の不具合が解消したとは断定しない。
