# 開発・リリース手順

## 動作確認

| 方法 | 手順 | 向いている場面 |
|---|---|---|
| デバッグ実行 | VS Code でこのフォルダを開いて F5（「Run Extension」） | 開発中にすぐ試す。普段のユーザー設定とは別のユーザーデータで、`test-fixtures/ws` を開いて起動する |
| 自動テスト | `npm test`（fnm 環境では `fnm exec -- npm.cmd test`） | 変更後の確認。CI でも同じものが走る |
| 手元で VSIX を作る | `npm run package` → コマンドパレット「Extensions: Install from VSIX...」で `click-to-open-externally-<version>.vsix` を選ぶ | 普段使いの VS Code に入れて試す |
| PR の VSIX | PR を作ると CI が VSIX を作り、PR にダウンロードリンクをコメントする。ダウンロードした .vsix を「Install from VSIX...」で入れる | リリース前に、マージ予定の版を普段の環境で試す |

普段の VS Code に入れた VSIX は、Marketplace 版を入れるとき（または拡張機能画面からアンインストール）に置き換わる。

## 初回の準備（1 回だけ）

1. https://marketplace.visualstudio.com/manage でパブリッシャーを作る（`mu-777` で作成済み）
2. `package.json` の `publisher` をパブリッシャー ID にする（`mu-777` に設定済み）
3. 同じ管理画面でパブリッシャーを開き、**Trusted Publishing → Create** で次のポリシーを作る

   | 項目 | 値 |
   |---|---|
   | Policy name | `Release workflow`（任意） |
   | Repository owner | `mu-777` |
   | Repository | `vscode-click-to-open-externally` |
   | Workflow | `release.yml` |
   | Environment | 空欄 |

   非公開リポジトリの場合、ポリシーは作ってから 48 時間以内に 1 度使わないと失効する（失効しても再度有効にできる）。

4. main にマージすると、そのまま `0.1.0` が公開される。3 のポリシーを作る前にマージすると、公開は認証エラーになる

## リリース

どちらかで、main のバージョンが Marketplace に公開され、VSIX 付きの GitHub Release（タグ `v<version>`）ができる。

- **Actions から**: Actions タブ → Release → Run workflow で `patch` / `minor` / `major` を選ぶ。バージョンを上げるコミットを main に push してから公開する
- **PR で**: PR の中で `package.json` の `version` を上げ（`npm version patch --no-git-tag-version`）、main にマージする

公開済みかどうかはタグ `v<version>` の有無で判定する。バージョンを上げずに main に push しても何も公開しない。

公開の前に Windows でテストを走らせ、失敗したら公開しない。直したコミットを main に push すれば、上げたバージョンのまま公開し直す。

## 説明ページと表示文言

- Marketplace のページは `README.md`（英語）、`package.json` の `icon`、`CHANGELOG.md` から作られる。直したら、バージョンを上げて公開すると反映される。日本語版の説明は `README.ja.md`
- バージョンを上げるときは `CHANGELOG.md` に変更点を書く
- 画面の文言は英語が基準。`package.json` の文言は `package.nls.json`（英語）と `package.nls.ja.json`（日本語）、ソース内の文言は `vscode.l10n.t('...')` と `l10n/bundle.l10n.ja.json` に書く。訳し漏れは `npm test` で失敗する
- デモ GIF は Actions タブ → Demo GIF → Run workflow で録り直せる。できた `demo-gif` を `images/` に置く
- アイコンの元データは `images/icon.svg`。直したら 256×256 の `images/icon.png` に書き出す

## うまくいかないとき

| 症状 | 対処 |
|---|---|
| 「Marketplace に公開」で認証エラー | Trusted Publishing のポリシーの値（owner / repo / `release.yml`）と、`publisher` の ID を確認する。初回だけ受け付けない場合は、管理画面から VSIX（`npm run package` で作る）を手動でアップロードし、`git tag v<version> && git push origin v<version>` でタグを付ける |
| 公開は成功したが Release の作成で失敗 | `gh release create v<version> <vsix> --title v<version> --generate-notes` を手元で実行する。タグがないままだと、次の push で同じバージョンを公開しようとして失敗する |
| main に push できない（ブランチ保護） | 「Actions から」の方法は main への直接 push を使う。ブランチ保護で `github-actions[bot]` を許可するか、「PR で」の方法を使う |
