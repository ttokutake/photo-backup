# GitHub Actions からの配信

初期状態では配信しない。Workers Builds の Git 接続は解除したままにする。保護された main の CI だけが配信できる。PR、再実行、手動の監査は配信しない。監査専用の `access-audit.yml`（Production Access audit）は CI から呼び出すほか、main で単独実行できる。

## 1. 監査を準備する

Cloudflare の対象アカウントで Manage Account → Account API Tokens → Create Token → Custom token を使う。2本を分け、対象を個別に選ぶ。個別指定できない場合は権限を広げずに止める。

| GitHub Environment    | Environment secret      | Cloudflare の対象と権限                                                                                               |
| --------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| cloudflare-read       | CLOUDFLARE_READ_TOKEN   | Individual Workers の photo-backup だけに Metadata Read-Only。Access: Apps の Read を写真用の Access アプリだけに付与 |
| cloudflare-production | CLOUDFLARE_DEPLOY_TOKEN | Individual Workers の既存 photo-backup だけに Editor                                                                  |

両方の Environment は main のみ。ポリシー、会員一覧、Zone、Route の権限は不要。Editor は Worker コードを変更できるので監査には使わない。

### 初回だけ行う操作

1. Zero Trust → Access controls → Applications で写真用アプリを開き、アプリ ID（UUID、AUD とは別）と宛先 Worker の workers.dev ホスト名を確認する。ホスト名が見えなければ Workers & Pages → photo-backup で確認する。共通 Allow ポリシーと Google のみが紐付き、Preview URLs が無効であることを確認する。
2. 設定変更の承認後、本人の GitHub CLI にログイン済みの Windows PowerShell 5.1 で下のブロック全体を一度だけ実行する。ホスト名（https:// や末尾の / を除く）とアプリ ID の入力は画面に表示されない。バケット名は既存の所有者名とリポジトリ名をハイフンで結び、リージョンは us-west-004 を使う。共有買い物リストから同一アカウント ID を取得する。トークンの再入力は不要。
3. 完了後、所有者が Actions → Production Access audit → Run workflow で main と `pin_candidate` を選ぶ。成功した実行の inspect にある `PHOTO_BACKUP_PIN=` の右側（64桁の小文字16進数）だけを同名の Repository variable に保存する。チェックを外してもう一度手動監査する。どちらも配信しない。
4. 配信前に下記の `MEMBERS` を登録する。監査に会員一覧の権限は不要。

`PHOTO_BACKUP_MODE` と `PHOTO_BACKUP_PIN` は初回登録前に未設定にしておく。`PHOTO_BACKUP_TARGET` は両環境の **Environment secret** に同じ値を保存する。公開ログに実値を出さないため Repository variable や手動実行の入力欄には入れない。途中で停止したら同じウィンドウを保ち、登録状況を確認する。片方だけ成功した場合は同じ `$target` で未登録の環境だけ再試行し、世代を作り直さない。

```powershell
. {
  $ErrorActionPreference = 'Stop'
  if ($env:GH_DEBUG) { throw 'Disable GH_DEBUG first' }
  $repo = 'ttokutake/photo-backup'
  $account = gh api repos/ttokutake/shared-shopping-list/actions/variables/CLOUDFLARE_ACCOUNT_ID --jq '.value'
  if ($LASTEXITCODE -ne 0 -or !$account -or $account -cnotmatch '^[0-9a-f]{32}$') { throw 'Account ID' }
  $names = @(gh api "repos/$repo/actions/variables" --paginate --jq '.variables[].name')
  if ($LASTEXITCODE -ne 0) { throw 'Repository variables' }
  foreach ($name in 'PHOTO_BACKUP_MODE','PHOTO_BACKUP_PIN','PHOTO_BACKUP_TARGET') {
    if ($names -contains $name) { throw "Already set: $name" }
  }
  $environments = 'cloudflare-read','cloudflare-production'
  foreach ($environment in $environments) {
    $keys = @(gh api "repos/$repo/environments/$environment/secrets" --paginate --jq '.secrets[].name')
    if ($LASTEXITCODE -ne 0 -or $keys -contains 'PHOTO_BACKUP_TARGET') { throw "Check $environment" }
  }
  $hostnameInput = Read-Host 'photo-backup workers.dev hostname only' -AsSecureString
  $appInput = Read-Host 'Access application ID' -AsSecureString
  $workerHost = [Net.NetworkCredential]::new('', $hostnameInput).Password.Trim().ToLowerInvariant()
  $application = [Net.NetworkCredential]::new('', $appInput).Password.Trim().ToLowerInvariant()
  if ($workerHost -cnotmatch '^photo-backup\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$') { throw 'Invalid hostname' }
  if ($application -cnotmatch '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$') { throw 'Invalid application ID' }
  $target = [ordered]@{
    host = $workerHost
    app = $application
    B2_BUCKET = $repo.Replace('/', '-')
    B2_REGION = 'us-west-004'
    SHARE_EPOCH = [guid]::NewGuid().ToString()
  } | ConvertTo-Json -Compress
  if ($names -contains 'CLOUDFLARE_ACCOUNT_ID') {
    $current = gh api "repos/$repo/actions/variables/CLOUDFLARE_ACCOUNT_ID" --jq '.value'
    if ($LASTEXITCODE -ne 0 -or $current -cne $account) { throw 'Account mismatch' }
  } else {
    gh variable set CLOUDFLARE_ACCOUNT_ID --repo $repo --body $account
    if ($LASTEXITCODE -ne 0) { throw 'Account variable' }
  }
  foreach ($environment in $environments) {
    $target | gh secret set PHOTO_BACKUP_TARGET --repo $repo --env $environment
    if ($LASTEXITCODE -ne 0) { throw "Target registration failed: $environment" }
  }
  'Ready for manual audit'
}
```

`SHARE_EPOCH` は目録の外に固定する小文字 UUID。目録の復元前には書込と閲覧を止め、新しい UUID に両環境を更新してから再開する。以前の値を再利用しない。変更すると全共有が失効する。通常の配信では再生成しない。

### 監査の範囲

`infra/trust.json` は共有買い物リストの main（8004550e0df3）で確認したホスト名、Google IdP とポリシー参照のハッシュ3点。ホスト名はアプリ名部分を同リスト名に置換して共通のアカウントサブドメインを確認する。別アプリの API、一覧、ポリシー本体や会員にはアクセスしない。指定したアプリ詳細に紐付け情報がなければ停止する。

初回も上記を照合し、アカウント、ホスト、Worker ID、アプリ ID、AUD、ポリシー ID、IdP ID の組全体の SHA-256 だけを候補として表示する。監査用の権限で GitHub 設定を書き換えない。固定後は値の不一致、未登録、両環境の設定差異で配信を止める。候補は配信の承認には使えない。

Worker の既存 Secret は `B2_KEY_ID` と `B2_APPLICATION_KEY`。GitHub には登録しない。監査は名前と型だけを確認する。B2 への疎通や鍵の有効性は判定しない。

読み取りトークンだけで Production Access audit を main から手動実行する。指定 Worker と単一アプリの紐付け、唯一の Allow 参照と IdP、AUD、匿名 GET がログインへ転送されることを確認する。ポリシー本体や会員を問い合わせない。転送先を追跡しない。監査の成功は実ユーザーのログイン確認を兼ねない。

## 2. 別途承認後に配信する

1. 配信トークンと、同じ cloudflare-production の Environment secret `MEMBERS` を登録する。後者は異なる2人の Access user_uuid を固定順で持つ JSON 配列（小文字 UUID）。順番を含めて目録の識別子なので変更すると別の目録になる。メールアドレスは使わない。
2. Repository variable `PHOTO_BACKUP_MODE` は既定で未設定。配信承認後に限り `publish` とする。次回以降、条件を満たした main push ごとに自動配信される。解除は次回以降に有効。進行中の実行は別途確認する。
3. verify でビルド、dry-run、Chrome と WebKit を通したファイルの SHA-256 を照合する。同じ main SHA の Default setup CodeQL が一意で両言語が成功し、Workers Builds のチェックが存在しないことを監査前と配信前に確認する。配信は直列で、監査結果は同じ実行、対象設定、成果物、5分以内に限定する。監査後に main や設定を変更しない。
4. 配信用の一時コピーだけで既存 workers.dev を維持し、preview は無効にする。`AUD` は監査した audience の SHA-256 に `sha256:` を付けた値。これと `B2_BUCKET`、`B2_REGION`、`SHARE_EPOCH` は Worker 変数。`MEMBERS` は一時ファイル経由で Worker Secret に反映し、既存の B2 Secrets は保持する。開発用 SEED、OBJECTS は渡さない。
5. CLI の Version ID、HOUSEHOLD、ASSETS と匿名ログインへの転送を確認する。反映後のエラーでは既に配信された可能性がある。自動再試行や自動ロールバックは行わず、稼働バージョンと Access を確認する。設定不備や権限不一致では Worker が目録、容量予約、B2、静的ファイルへのアクセスを拒否する。

実データ投入前に、別途承認を得て隔離した試験バケットと目録で [疎通・復元試験](design.md) を行う。2人のログイン、第三者の拒否、共有解除、原本一致、8 MiB 転送時の CPU と実機の操作を確認する。試験用と本番の目録、鍵、バケットを混在させない。
