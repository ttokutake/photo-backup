# Photo Backup

夫婦それぞれが選んだ写真・動画を手動で保存し、必要な項目だけを相手と共有するアプリです。

## ローカル開発

開発サーバーは認証とストレージを模擬し、Cloudflare Access や B2 には接続しません。鍵や個人データは使わず、`tests/fixtures` の合成ファイルだけで試してください。

Node.js は [.node-version](.node-version)、pnpm は [package.json](package.json) の `packageManager` に合わせてください。依存関係の固定版は [pnpm-lock.yaml](pnpm-lock.yaml)、CI で使うツールと Actions の指定は [CI ワークフロー](.github/workflows/ci.yml) で確認できます。

```sh
pnpm install --frozen-lockfile
pnpm dev:seed
pnpm dev
```

ローカルの `127.0.0.1:4176` をブラウザーで開きます。固定ポートが使用中なら起動に失敗します。変更後は再起動し、ブラウザーでページを再読み込みします。seed は合成 JPEG・MP4 と2人分の目録を .seed に再作成します。通常は A、停止後に `PHOTO_MEMBER=b pnpm dev` で B として確認できます。起動時の利用者は開発用の模擬認証です。

「＋ 追加」で A の初期一覧にない night.jpg を選びます。「未保存分をバックアップ」を押すと一覧下部で結果を確認できます。再度選ぶと「保存済み」になります。共有確認には全画面で「相手に共有」を押し、B で再起動してください。

目録・進捗は workerd の SQLite Durable Object、追加した原本と縮小画像は模擬ストレージに保存します。どちらも .wrangler/s3 配下に残り、seed の再実行で上書きしません。従来の .wrangler/manual には触れず、移行もしません。E2E は実行ごとに別の .wrangler/test-* を使います。これらはローカルの一時検証用です。環境破棄後の復旧には使えません。

## 検証

開発サーバーを止め、同じポートを空けて実行します。

`scripts` と `infra` は Node.js の標準機能で型を除去して実行します。型検査は `pnpm typecheck` で行います。

`pnpm check:files` は Git の追跡対象を調べます。新しいファイルは `git add` してから確認してください。

```sh
pnpm check
pnpm test
node infra/check-main.test.ts
node infra/release.test.ts
pnpm build
node scripts/catalog.test.ts
pnpm exec playwright install --with-deps chromium webkit
pnpm test:e2e
```

Chrome 導入済みの CI は Chrome と WebKit を使います。システム Chromium だけで確認する場合は `CHROMIUM_PATH=/usr/bin/chromium pnpm test:e2e --project=chromium` を使います。build は Vite と Wrangler dry-run、E2E は生成した Worker を workerd で起動します。上記のコマンドではデプロイしません。

[操作と制約](docs/spec.md)・[権限、保存方式、計測](docs/design.md)

## 本番配信

配信は既定で無効です。[配信前監査と GitHub Actions の設定](docs/production.md)に沿って、配信を有効にする前に手動監査の成功を確認します。配信を有効にすると、保護された main への次回以降の push ごとに CI が再監査し、検査に合格した Worker を配信します。
