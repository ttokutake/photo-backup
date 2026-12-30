# Photo Backup

夫婦それぞれの写真・動画をスマホで閲覧し、原本を保存するための試作です。現在は合成した風景だけを使います。実際のバックアップはまだできません。鍵や個人データを置かないでください。

## 開発

Node 26.x と pnpm 12.31.0 を使います。

```sh
pnpm install --frozen-lockfile
pnpm dev:seed
pnpm dev
```

ローカルの `127.0.0.1:4176` をブラウザーで開きます。固定ポートが使用中なら起動に失敗します。変更後は再起動し、画面の「更新」で再読み込みします。seed は合成 JPEG・MP4 と2人分の目録を .seed に再作成します。通常起動は利用者 A 固定です。DB・外部接続・認証情報は不要です。

## 検証

開発サーバーを止め、同じポートを空けて実行します。

```sh
pnpm check
pnpm test
pnpm build
pnpm exec playwright install --with-deps chromium webkit
pnpm test:e2e
```

Chrome 導入済みの CI は Chrome と WebKit を使います。システム Chromium だけで確認する場合は `CHROMIUM_PATH=/usr/bin/chromium pnpm test:e2e --project=chromium` を使います。build は Vite と Wrangler dry-run、E2E は生成した Worker を workerd で起動します。デプロイは行いません。

[操作と次の仕様](docs/spec.md)・[権限、保存方式、計測](docs/design.md)
