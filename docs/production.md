# GitHub Actions からの配信

初期状態では配信しない。Workers Builds の Git 接続は解除したままにする。保護された main の CI だけが配信できる。PR、再実行、手動の監査は配信しない。監査専用の `access-audit.yml`（Production Access audit）は CI から呼び出すほか、main で単独実行できる。

## 1. 監査を準備する

Cloudflare の対象アカウントで Manage Account → Account API Tokens → Create Token → Custom token を使う。2本を分け、対象を個別に選ぶ。個別指定できない場合は権限を広げずに止める。

| GitHub Environment    | Environment secret      | Cloudflare の対象と権限                                                                                               |
| --------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| cloudflare-read       | CLOUDFLARE_READ_TOKEN   | Individual Workers の photo-backup だけに Metadata Read-Only。Access: Apps の Read を写真用の Access アプリだけに付与 |
| cloudflare-production | CLOUDFLARE_DEPLOY_TOKEN | Individual Workers の既存 photo-backup だけに Editor                                                                  |

両方の Environment は main のみ。ポリシー、会員一覧、Zone、Route の権限は不要。Editor は Worker コードを変更できるので監査には使わない。

GitHub の Settings → Secrets and variables → Actions → Variables に以下を登録する。実値はコミットしない。

- `CLOUDFLARE_ACCOUNT_ID` は小文字16進32桁。
- `PHOTO_BACKUP_TARGET` は以下のキーを持つ JSON オブジェクト。全値は文字列。会員や鍵を含めない。
  - `worker` は Worker ID（小文字16進32桁）、`host` は既存の workers.dev ホスト名のみ。Preview URLs は無効。
  - `app` は Access アプリ ID、`policy` は既存の共通 Allow ポリシー ID、`idp` は Google IdP ID。各値は小文字 UUID。
  - `B2_BUCKET` と `B2_REGION` は [B2 設計](design.md) の制約に従う。キーの対象と一致させる。
  - `SHARE_EPOCH` は新規の小文字 UUID を生成し固定する。目録の復元前には書込と閲覧を止め、新しい UUID に変更してから再開する。以前の値を再利用しない。変更すると全共有が失効する。

Worker の既存 Secret は `B2_KEY_ID` と `B2_APPLICATION_KEY`。GitHub には登録しない。監査は名前と型だけを確認する。B2 への疎通や鍵の有効性は判定しない。

読み取りトークンだけで Production Access audit を main から手動実行する。指定 Worker と単一アプリの紐付け、唯一の Allow 参照と IdP、AUD、匿名 GET がログインへ転送されることを確認する。ポリシー本体や会員を問い合わせない。転送先を追跡しない。監査の成功は実ユーザーのログイン確認を兼ねない。

## 2. 別途承認後に配信する

1. 配信トークンと、同じ cloudflare-production の Environment secret `MEMBERS` を登録する。後者は異なる2人の Access user_uuid を固定順で持つ JSON 配列（小文字 UUID）。順番を含めて目録の識別子なので変更すると別の目録になる。メールアドレスは使わない。
2. Repository variable `PHOTO_BACKUP_MODE` は既定で未設定。配信承認後に限り `publish` とする。次回以降、条件を満たした main push ごとに自動配信される。解除は次回以降に有効。進行中の実行は別途確認する。
3. verify でビルド、dry-run、Chrome と WebKit を通したファイルの SHA-256 を照合する。同じ main SHA の Default setup CodeQL が一意で両言語が成功し、Workers Builds のチェックが存在しないことを監査前と配信前に確認する。配信は直列で、監査結果は同じ実行、対象設定、成果物、5分以内に限定する。監査後に main や設定を変更しない。
4. 配信用の一時コピーだけで既存 workers.dev を維持し、preview は無効にする。`AUD` は監査した audience の SHA-256 に `sha256:` を付けた値。これと `B2_BUCKET`、`B2_REGION`、`SHARE_EPOCH` は Worker 変数。`MEMBERS` は一時ファイル経由で Worker Secret に反映し、既存の B2 Secrets は保持する。開発用 SEED、OBJECTS は渡さない。
5. CLI の Version ID、HOUSEHOLD、ASSETS と匿名ログインへの転送を確認する。反映後のエラーでは既に配信された可能性がある。自動再試行や自動ロールバックは行わず、稼働バージョンと Access を確認する。設定不備や権限不一致では Worker が目録、容量予約、B2、静的ファイルへのアクセスを拒否する。

実データ投入前に、別途承認を得て隔離した試験バケットと目録で [疎通・復元試験](design.md) を行う。2人のログイン、第三者の拒否、共有解除、原本一致、8 MiB 転送時の CPU と実機の操作を確認する。試験用と本番の目録、鍵、バケットを混在させない。
