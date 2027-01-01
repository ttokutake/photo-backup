# 原本の直接送信を試す条件

本番では原本とサムネイルの送受信を従来どおり Worker 経由にする。直接送信の試験は Playwright の合成 MP4 とループバックの模擬 S3 に限る。実バケットの設定変更は不要。

## なぜ全件を切り替えないか

- B2 は[署名付き URL のアップロード](https://www.backblaze.com/docs/cloud-storage-s3-compatible-api)に対応する。ただし [SigV4 のクエリ署名](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-query-string-auth.html) は UNSIGNED-PAYLOAD を使う。[UploadPart](https://www.backblaze.com/apidocs/s3-upload-part) と [ListParts](https://www.backblaze.com/apidocs/s3-list-parts) の公開仕様から、署名した x-amz-checksum-sha256 と違う本文を B2 が必ず拒否することは確認できない。ETag、サイズ、ブラウザーの成功報告だけでは既存の SHA-256 照合を代替できない。検証目的で原本をダウンロードし直すこともしない。
- 単独 PUT は期限内の再利用で確定後も新たな版が残り得る。先頭区間はファイル形式検査が必要。小さい写真、サムネイル、先頭 8 MiB は引き続き Worker で検証する。分割時の後続区間は完了後に uploadId が失効し、確定版に書けない。
- 秘密鍵は署名側に残る。署名付き URL 自体は期限付きの書込権限であり、X-Amz-Credential に識別子が含まれる。識別子の端末開示も禁止する場合は採用できない。URL を保存・記録・転送しない。

## 隔離試験

通常の seed と build 後に `pnpm exec playwright test e2e/direct.spec.ts`。既存画面で選択、予約、先頭区間送信を行い、試験用クライアントが後続区間だけを別ポートへ PUT する。本人と世代を検査した目録で次の区間だけに 60 秒の署名を発行する。宛先、uploadId、番号、長さ、SHA-256 を固定し、送信先が本文のハッシュを検証すると仮定する。サーバーが ListParts で受領を照合し、再開時も確認できた区間は再送しない。確定時は従来の Complete と HEAD、復元時も認証付き経路を使う。署名と照合は同じ模擬実装なので、実サービスとの相互運用は未確認。

サムネイルあり・正常時の原本 n 区間（n ≥ 2）で、アプリへの書込は n+2 回から 2n+1 回、ストレージ操作は n+4 回から 2n+3 回になる。直接 PUT は n−1 回、ブラウザーによる OPTIONS も発生し得る。Worker を通る原本は先頭 8 MiB のみ。端末から送る本文量と事前ハッシュ処理は変わらない。実回線の速度向上や費用削減は保証できない。

## 別途承認を得て確かめること

1. 隔離した非公開試験バケットで readFiles / writeFiles に限定する。版の列挙・削除用の listFiles / deleteFiles は別目的で、直接送信のために追加しない。旧予約、期限掃除、ライフサイクルを変更しない。
2. [CORS](https://www.backblaze.com/docs/cloud-storage-cross-origin-resource-sharing-rules) は正確なアプリの HTTPS オリジンだけ、S3 PUT（s3_put）、許可ヘッダー x-amz-checksum-sha256、公開ヘッダー ETag に絞る。先行する広い規則がないことを確認する。Content-Length はブラウザーが付ける。CSP の connect-src は対象の B2 ホストだけ追加する。動画取得やダウンロードに署名 URL を使わない。
3. 合成データで正しい本文のみ受領され、同じ長さの改変本文・署名改変・期限切れでは新規作成も既存区間の置換も起きないことを ListParts で確認する。失敗時に直ちに中継で再送せず受領を照合する。不明なら停止する。これらの条件を満たせるまでは本番で発行しない。

## ブラウザーからの送信回数

合成 MP4 をローカル Chromium で選び、開始から完了表示までを計測した一例。送信先では受信メソッドだけを記録した。端末合計はアップロードに限定し、一覧の閲覧や完了後の一覧更新を含めない。

| 原本・経路    | アプリ API | 直接 PUT | OPTIONS | 端末合計 | Worker 経由の原本 |    時間 |
| ------------- | ---------: | -------: | ------: | -------: | ----------------: | ------: |
| 1 MiB・共通   |          3 |        0 |       0 |        3 |             1 MiB |  465 ms |
| 100 MiB・中継 |         15 |        0 |       0 |       15 |           100 MiB | 6380 ms |
| 100 MiB・試作 |         27 |       12 |      12 |       51 |             8 MiB | 3471 ms |

[事前確認のキャッシュ](https://fetch.spec.whatwg.org/#cors-preflight-cache)には URL が含まれる。Max-Age を 600 秒にしても、区間ごとに URL が変わるため、上の試行では毎回 OPTIONS が発生した。16 MiB の別試行では試作の方が遅い場合もあった。実際の回線と B2 での所要時間は未確認。
