# GitHub Actions からの配信

初期状態では配信しない。Workers Builds の Git 接続は解除したままにする。保護された main の CI だけが配信できる。PR、再実行、手動の監査は配信しない。配信前の監査は CI の通常ジョブ、手動・定期監査は `access-audit.yml`（Production Access audit）で実行する。各ジョブは `cloudflare-read` を直接指定し、同じ `infra/access.mjs` で検証する。

## 1. 監査を準備する

Cloudflare の対象アカウントで Manage Account → Account API Tokens → Create Token → Custom token を使う。2本を分け、対象を個別に選ぶ。個別指定できない場合は権限を広げずに止める。

| GitHub Environment    | Environment secret      | Cloudflare の対象と権限                                                                                               |
| --------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| cloudflare-read       | CLOUDFLARE_READ_TOKEN   | Individual Workers の photo-backup だけに Metadata Read-Only。Access: Apps の Read を写真用の Access アプリだけに付与 |
| cloudflare-production | CLOUDFLARE_DEPLOY_TOKEN | Individual Workers の既存 photo-backup だけに Editor                                                                  |

両方の Environment は main のみ。ポリシー、会員一覧、Zone、Route の権限は不要。Editor は Worker コードを変更できるので監査には使わない。

### 初回だけ行う操作

1. Zero Trust → Access controls → Applications で写真用アプリを開き、宛先が photo-backup、共通 Allow ポリシー1件、Google のみで自動転送有効、アプリのセッション期間が168時間、Preview URLs が無効であることを確認する。共通ポリシー自体の条件・期間は検査しない。
2. 設定変更の承認後、本人の GitHub CLI にログイン済みの Windows PowerShell で下のブロック全体を一度だけ実行する。Worker のホスト名とアプリ ID は自動取得する。バケット名は既存の所有者名とリポジトリ名をハイフンで結び、リージョンは us-west-004 を使う。共有買い物リストから同一アカウント ID を取得する。トークンの再入力は不要。
3. 完了後、所有者が Actions → Production Access audit → Run workflow で main と `pin_candidate` を選ぶ。成功した実行の inspect にある `PHOTO_BACKUP_PIN=` の右側（64桁の小文字16進数）だけを同名の Repository variable に保存する。下記の SQLite 確認値も登録してからチェックを外してもう一度手動監査する。どちらも配信しない。
4. 配信前に下記の `ACCESS_ALLOWED_EMAILS_JSON` を登録する。監査に会員一覧の権限は不要。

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
  foreach ($name in 'PHOTO_BACKUP_MODE','PHOTO_BACKUP_PIN','PHOTO_BACKUP_SQLITE_PIN','PHOTO_BACKUP_TARGET') {
    if ($names -contains $name) { throw "Already set: $name" }
  }
  $environments = 'cloudflare-read','cloudflare-production'
  foreach ($environment in $environments) {
    $keys = @(gh api "repos/$repo/environments/$environment/secrets" --paginate --jq '.secrets[].name')
    if ($LASTEXITCODE -ne 0 -or $keys -contains 'PHOTO_BACKUP_TARGET') { throw "Check $environment" }
  }
  $target = [ordered]@{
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

`infra/trust.json` は共有買い物リストの main（8004550e0df3）で確認したホスト名、Google IdP とポリシー参照のハッシュ3点。ホスト名はアプリ名部分を同リスト名に置換して共通のアカウントサブドメインを確認する。個別トークンで見える Access アプリ一覧が厳密に1件で、期待する Worker と一致する場合だけその詳細を取得する。件数不明なら次ページが空か確認する。権限不足、複数件、一覧と詳細の不一致では停止し、権限を広げない。ポリシー本体や会員にはアクセスしない。既に登録済みの app があれば引き続き照合する。

監査では Worker メタデータから HTTPS の正規ホストを取得し、厳密な写真用の名前と既知のサブドメインを検証する。既に登録済みの host があれば引き続き照合する。配信直前にも対象 Worker の Editor 権限でメタデータを取得し、監査した同一 Worker ID とホストの一致を確認する。ホスト名はジョブ出力に含めない。

初回も上記を照合し、アカウント、ホスト、Worker ID、アプリ ID、AUD、ポリシー ID、IdP ID、既存のローカル DO のクラス・移行タグ・名前空間 ID の組全体の SHA-256 だけを候補として表示する。監査用の権限で GitHub 設定を書き換えない。固定後は値の不一致、未登録、両環境の設定差異で配信を止める。候補は配信の承認には使えない。

Worker の既存 Secret は `B2_KEY_ID` と `B2_APPLICATION_KEY`。GitHub には登録しない。監査は最新バージョンの両方の名前と型（`secret_text`）を確認し、そのバージョンだけがトラフィックの100%を受けていることを照合する。未配信の新版がある場合や段階配信中は停止する。B2 への疎通や鍵の有効性は判定しない。

初回置き換え前の旧版は、バージョン作成と稼働中のデプロイがともに監査実行 52742513690 の開始時刻（2026-12-30 11:41:09 UTC）より前で、タグ `v1`、exports と migrations の詳細なし、バインディングが B2 の両 Secret・`ASSETS`・ローカル `HOUSEHOLD`（クラス `Household`）の4件だけの場合に限る。再アップロードやロールバックで作られた新しいデプロイは対象外。時刻は更新しない。

### SQLite の確認

配信 OFF のまま、所有者が Cloudflare Dashboard → Durable Objects → `photo-backup` の対象クラス（初期化前は `Household`、初期化後は `HouseholdV2`）→ Metrics で、個別オブジェクトの絞り込みを外し、[SQLite 専用の「合計ストレージ」グラフ](https://developers.cloudflare.com/changelog/post/2026-07-20-durable-objects-total-storage-metrics/)を確認する。表示が確認できない場合は停止する。0 B でも既存データがないとは保証できない。旧目録を開いたり移行したりしない。

この画面の URL にある名前空間 ID（小文字16進32桁）を `namespaceID`、登録済みの PIN を `PHOTO_BACKUP_PIN` として、手元で `SHA256(UTF8(JSON.stringify(["sqlite-confirmation-v1", PHOTO_BACKUP_PIN, namespaceID])))` を計算する。小文字16進64桁の結果だけを Repository variable `PHOTO_BACKUP_SQLITE_PIN` に保存する。ID をログや Actions 入力に残さない。

[名前空間の保存方式は作成後に変更できない](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)。既存 PIN を維持し、所有者が main の Production Access audit を `pin_candidate=false` で実行する。通常監査と配信直前に稼働版の名前空間 ID と PIN から確認値を再計算する。値の欠落・変更・不一致で停止し、自動再登録しない。名前空間一覧 API は呼ばない。PIN や名前空間の変更時は配信を止め、旧データの保全と本人による再確認を要する。

リポジトリの `v1` 定義は維持する。既存の名前空間を再利用する配信用の一時設定には移行命令を含めない。以下の一度限りの初期化を除き、配信前後とも同じ名前空間を必須とし、`secrets.required` で B2 の両 Secret の継承と会員 Secret の設定を要求する。欠落時は停止する。

読み取りトークンだけで Production Access audit を main から手動実行する。指定 Worker と単一アプリの紐付け、唯一の Allow 参照と IdP、AUD、匿名 GET がログインへ転送されることを確認する。ポリシー本体や会員を問い合わせない。転送先を追跡しない。監査の成功は実ユーザーのログイン確認を兼ねない。

同じ Production Access audit が毎日 UTC 22時43分（日本時間翌朝7時43分）に実行を試みる。保護された main で `PHOTO_BACKUP_MODE` が `publish`、PIN とアカウント ID が設定済みの場合だけ読み取り監査を行う。無効時はジョブをスキップする。有効時の Secret 不足や照合エラーは失敗として扱う。日次と手動の監査からは配信用の出力を作らない。監査失敗時にも既存の配信は自動停止しない。

### 写真の目録を一度だけ初期化する場合

**取り消し不可。** [Delete migration](https://developers.cloudflare.com/durable-objects/reference/durable-object-class-migrations-legacy/) は `photo-backup` の `Household` 名前空間を全インスタンスごと永久削除する。旧目録、重複判定、容量と未完了予約、共有、本人の紐付け（KV）も消える。[deleteAll()](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#deleteall) は呼び出した個別オブジェクトに限られる。B2 のファイル、Access の設定やログインセッション、端末の原本と設定、他アプリは削除しない。

1. 2人とも送信を停止し、未完了のリクエストがないことを確認する。B2 の Browse Files で対象バケットの旧バージョンと非表示ファイル、Unfinished Large Files で未完了分を確認する。残っていると目録だけ消えて原本が孤立する。自動削除や再登録はしない。
2. 永久削除と再固定の承認後のみ、既存の両 PIN を維持し、Repository variable `PHOTO_BACKUP_RESET_HEAD` に確認した PR の head SHA 全40桁を一時登録する。`publish` で通常マージする。監査と配信は親コミットが順に `f94d0b2c7dcc29d94f03a48f675484ee3f8f2bbb` と指定 SHA の場合だけ許可する。別の main では停止して再レビューする。
3. 初期化時のみ配信ジョブが既存の配信用トークンで Wrangler と同じ `GET workers/services/photo-backup` を1回追加し、`default_environment.script.migration_tag` と100%稼働版の `v1` の一致を確認する。固定済みの稼働中の v1 アプリに限り、配信用の一時設定にだけ `deleted_classes: ["Household"]` を追加し、同じ移行で SQLite の `HouseholdV2` を作る。配信後は v2、新しい名前空間 ID、同じ `HOUSEHOLD` バインディングと通常の配信後検査が必須。失敗時は再実行せず稼働版を確認する。旧版へのロールバックでデータは戻らない。
4. 実行終了後に一時変数を削除し、配信を OFF にする。成功を確認した場合だけ旧 `PHOTO_BACKUP_PIN` と `PHOTO_BACKUP_SQLITE_PIN` を外す。所有者が上記の手動監査で `pin_candidate=true` を実行し、新しい PIN を固定する。`HouseholdV2` の Metrics で SQLite を確認して確認値を再登録し、`pin_candidate=false` の成功後に通常配信設定へ戻す。旧 PIN のままでは監査は通らない。2人ともページを再読み込みしてから利用を再開する。許可済みの各メールに対し最初の認証済み API 利用で本人を再固定する。

初期化が止まった場合、`RELEASE_SERVICE_FORBIDDEN` はサービス情報の読み取り拒否、`RELEASE_SERVICE_TAG_MISSING` はタグの欠落・形式不正、`RELEASE_SERVICE_TAG_MISMATCH` はタグの不一致を示す。これらは Wrangler 起動前の停止で、権限を広げたり旧タグを補ったりしない。照合後に Wrangler が独自に再取得するため、配信中の並行変更を避ける。

`RELEASE_CLI_*`、`RELEASE_CLEANUP`、`RELEASE_POST_*` の場合や実行中断時は反映済みの可能性がある。自動再試行せず、一時変数を外し配信 OFF・両 PIN 保持で手動監査する。旧 PIN 不一致だけで成功と判断しない。必要なら Cloudflare の Audit Logs で対象 Worker の該当時刻を確認する。CLI の出力や応答本文は公開しない。

## 2. 別途承認後に配信する

1. 配信トークンと、同じ cloudflare-production の Environment secret `ACCESS_ALLOWED_EMAILS_JSON` を登録する。本人が既存の買い物リストと同じ形式で、異なる2人のメールアドレスの JSON 配列を入力する。Access のユーザー UUID の手入力は不要。配列順は問わない。メールの変更時は配信を止め、下記の手順で所有者を確認する。
2. Repository variable `PHOTO_BACKUP_MODE` は既定で未設定。配信承認後に限り `publish` とする。次回以降、条件を満たした main push ごとに自動配信される。解除は次回以降に有効。進行中の実行は別途確認する。
3. verify でビルド、dry-run、Chrome と WebKit を通したファイルの SHA-256 を照合する。同じ main SHA の Default setup CodeQL が一意で両言語が成功し、Workers Builds のチェックが存在しないことを監査前と配信前に確認する。配信は直列で、監査結果は同じ実行、対象設定、成果物、5分以内に限定する。監査後に main や設定を変更しない。
4. 配信用の一時コピーだけで既存 workers.dev を維持し、preview は無効にする。`AUD` は監査した audience の SHA-256 に `sha256:` を付けた値。これと `B2_BUCKET`、`B2_REGION`、`SHARE_EPOCH` は Worker 変数。`ACCESS_ALLOWED_EMAILS_JSON` は一時ファイル経由で Worker Secret に反映し、既存の B2 Secrets は保持する。開発用 SEED、OBJECTS は渡さない。
5. 配信直前に監査時と同じ版が稼働中であることを照合する。配信後は初期 Worker の例外を認めず、同じ Worker で CLI の返した新版だけが100%稼働し、B2 の両 Secret・会員 Secret・HOUSEHOLD が存在し、Static Assets の設定とバインディングがなく、匿名アクセスがログインに転送されることを確認する。反映後のエラーでは既に配信された可能性がある。自動再試行や自動ロールバックは行わず、稼働バージョンと Access を確認する。設定不備や権限不一致では Worker が目録、容量予約、B2、静的ファイルへのアクセスを拒否する。

実データ投入前に、別途承認を得て隔離した試験バケットと目録で [疎通・復元試験](design.md) を行う。2人のログイン、第三者の拒否、共有解除、原本一致、8 MiB 転送時の CPU と実機の操作を確認する。試験用と本番の目録、鍵、バケットを混在させない。

### 利用者の変更と復旧

買い物リストと同じく、前後の空白を拒否し、ASCII の大文字を小文字に変換する。別名やドットを展開しない。正規化後に異なる2人を昇順に並べ、所有者 a と b を割り当てる。AUD とこの配列から得たハッシュが目録名となる。配列を反転しても目録と所有者は変わらない。メールと UUID を B2 キー、目録名、ログに残さない。

Access の検証済み本人情報から得た UUID のハッシュを初回 API 利用時に各枠に固定する。同じメールを使う別 UUID、同一 UUID の別枠利用を拒否する。初回は本人がそれぞれログインし、共有前に両者の目録を確認する。

旧 UUID 配列方式は本番未配信で、移行対象の実データはない。旧目録への自動フォールバックは行わない。メールの実変更や AUD 変更では別目録となり、古い原本や容量予約を引き継がない。変更・復元時はログインと書き込みを止め、旧目録、所有者、本人の同一性、容量、原本を照合してから別途承認した移行を行う。空の目録で運用を再開したり、枠の固定を削除して所有権を移したりしない。共有世代を更新してから本人のみで復元を検証する。
