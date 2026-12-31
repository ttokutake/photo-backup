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

配信 OFF のまま、所有者が Cloudflare Dashboard → Durable Objects → `photo-backup` の `Household` → Metrics で、個別オブジェクトの絞り込みを外し、[SQLite 専用の「合計ストレージ」グラフ](https://developers.cloudflare.com/changelog/post/2026-07-20-durable-objects-total-storage-metrics/)を確認する。表示が確認できない場合は停止する。0 B でも既存データがないとは保証できない。旧目録を開いたり移行したりしない。

この画面の URL にある名前空間 ID（小文字16進32桁）を `namespaceID`、登録済みの PIN を `PHOTO_BACKUP_PIN` として、手元で `SHA256(UTF8(JSON.stringify(["sqlite-confirmation-v1", PHOTO_BACKUP_PIN, namespaceID])))` を計算する。小文字16進64桁の結果だけを Repository variable `PHOTO_BACKUP_SQLITE_PIN` に保存する。ID をログや Actions 入力に残さない。

[名前空間の保存方式は作成後に変更できない](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)。既存 PIN を維持し、所有者が main の Production Access audit を `pin_candidate=false` で実行する。通常監査と配信直前に稼働版の名前空間 ID と PIN から確認値を再計算する。値の欠落・変更・不一致で停止し、自動再登録しない。名前空間一覧 API は呼ばない。PIN や名前空間の変更時は配信を止め、旧データの保全と本人による再確認を要する。

通常配信では `v2` の既存クラスを使う。既存の名前空間を再利用する配信用の一時設定には移行命令を含めない。配信前後とも同じ名前空間を必須とし、`secrets.required` で B2 の両 Secret の継承と会員 Secret の設定を要求する。欠落時は停止する。

読み取りトークンだけで Production Access audit を main から手動実行する。指定 Worker と単一アプリの紐付け、唯一の Allow 参照と IdP、AUD、匿名 GET がログインへ転送されることを確認する。ポリシー本体や会員を問い合わせない。転送先を追跡しない。監査の成功は実ユーザーのログイン確認を兼ねない。

同じ Production Access audit が毎日 UTC 22時43分（日本時間翌朝7時43分）に実行を試みる。保護された main で `PHOTO_BACKUP_MODE` が `publish`、PIN とアカウント ID が設定済みの場合だけ読み取り監査を行う。無効時はジョブをスキップする。有効時の Secret 不足や照合エラーは失敗として扱う。日次と手動の監査からは配信用の出力を作らない。監査失敗時にも既存の配信は自動停止しない。

## 2. 別途承認後に配信する

1. 配信トークンと、同じ cloudflare-production の Environment secret `ACCESS_ALLOWED_EMAILS_JSON` を登録する。本人が既存の買い物リストと同じ形式で、異なる2人のメールアドレスの JSON 配列を入力する。Access のユーザー UUID の手入力は不要。配列順は問わない。メールの変更時は配信を止め、下記の手順で所有者を確認する。
2. Repository variable `PHOTO_BACKUP_MODE` は既定で未設定。配信承認後に限り `publish` とする。次回以降、条件を満たした main push ごとに自動配信される。解除は次回以降に有効。進行中の実行は別途確認する。
3. verify でビルド、dry-run、Chrome と WebKit を通したファイルの SHA-256 を照合する。同じ main SHA の Default setup CodeQL が一意で両言語が成功し、Workers Builds のチェックが存在しないことを監査前と配信前に確認する。配信は直列で、監査結果は同じ実行、対象設定、成果物、5分以内に限定する。監査後に main や設定を変更しない。
4. 配信用の一時コピーだけで既存 workers.dev を維持し、preview は無効にする。`AUD` は監査した audience の SHA-256 に `sha256:` を付けた値。これと `B2_BUCKET`、`B2_REGION`、`SHARE_EPOCH` は Worker 変数。`ACCESS_ALLOWED_EMAILS_JSON` は一時ファイル経由で Worker Secret に反映し、既存の B2 Secrets は保持する。開発用 SEED、OBJECTS は渡さない。
5. 配信直前に監査時と同じ版が稼働中であることを照合する。配信後は初期 Worker の例外を認めず、同じ Worker で CLI の返した新版だけが100%稼働し、B2 の両 Secret・会員 Secret・HOUSEHOLD が存在し、Static Assets の設定とバインディングがなく、匿名アクセスがログインに転送されることを確認する。反映後のエラーでは既に配信された可能性がある。自動再試行や自動ロールバックは行わず、稼働バージョンと Access を確認する。設定不備や権限不一致では Worker が目録、容量予約、B2、静的ファイルへのアクセスを拒否する。

実データ投入前に、別途承認を得て隔離した試験バケットと目録で [疎通・復元試験](design.md) を行う。2人のログイン、第三者の拒否、共有解除、原本一致、8 MiB 転送時の CPU と実機の操作を確認する。試験用と本番の目録、鍵、バケットを混在させない。

### 写真専用の名前空間を一度だけ置き換える

**別途、永久削除の承認が必要。** [クラス削除](https://developers.cloudflare.com/durable-objects/reference/durable-object-class-migrations-legacy/)は `photo-backup` の旧 `Household` **全インスタンス**の原本への参照、共有、予約、容量、世代、本人情報、旧 KV を含む保存データを失う。元に戻せない。B2 のファイルは消えず、参照を失う。実行前に必要な原本を退避し、旧バージョン・未完了分を含むバケット状態を確認する。全端末で送信・再試行を止め、通信が終わったらタブとアプリを閉じる。他の配信も止める。

1. 所有者はスマホの GitHub → photo-backup → Settings → Secrets and variables → Actions → Variables で、既存の `PHOTO_BACKUP_MODE=publish` と両 PIN を維持する。承認した PR の **head の40桁 SHA** だけを一時的な Repository variable `PHOTO_BACKUP_RESET_HEAD` に保存する。main が `ea8e7ac8ba5937db4d686696d7b6e24c71715572` のまま、PR の SHA と検査に変更がないときのみ通常マージする。
2. そのマージによる main 初回 CI で verify・CodeQL・audit・publish・confirm-reset の成功を確認する。2 つの親コミットの SHA、旧 PIN、稼働版、サービスの v1 を照合し、検査済み Worker と固定の `v1 → v2` の 1 ステップを同じ [Scripts API](https://developers.cloudflare.com/api/workers/legacy/scripts/methods/update/) に一度だけ送る。旧クラスを削除し、`new_sqlite_classes` で `HouseholdV2` を新設、`HOUSEHOLD` と既存 Secret を維持する。SQLite の根拠はこの作成命令と受領版の新しい名前空間の一致。全アカウントの一覧や保存データは取得しない。
3. 同じ main の版が Cloudflare Deployments で 100%、Durable Objects で写真の `HouseholdV2` の SQLite 専用「合計ストレージ」が確認できることを確かめる。旧クラスの表示が残る場合や対象が不明な場合は停止する。**移行直後の旧 PIN では次の配信は通らない。**
4. Variables で `PHOTO_BACKUP_MODE` を削除して配信を止め、一時変数 `PHOTO_BACKUP_RESET_HEAD` を削除する。同じ実行の読み取り専用 **confirm-reset** → **Confirm replacement and print only the two PIN candidates** に出た `PHOTO_BACKUP_PIN`、`PHOTO_BACKUP_SQLITE_PIN` の右辺だけを、それぞれ同名の変数に上書きする。各64桁の小文字16進数。ID、トークン、画面は共有しない。
5. Actions → Production Access audit → Run workflow で main、`pin_candidate` **オフ**を指定する。本人実行の同じ SHA で監査成功後に限り `PHOTO_BACKUP_MODE` を `publish` に戻す。変数の保存だけでは再配信されない。アプリを再読み込みして空の一覧を確認する。

旧クラスを残して先に切り替えると、削除のためにもう一度配信とタグの再固定が必要になり、旧データも残る。今回は旧データを必要としないことを確認した場合だけ、1 回の移行を使う。[クラスのライフサイクル変更をまたぐロールバックはできない](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#bindings)。移行後に修正する場合は、新しい名前空間を維持して前進する。

失敗・スキップ・応答喪失時は MODE を削除し、一時変数を撤去、両 PIN は変更しない。再実行・再送・ロールバックは禁止。移行送信後の失敗時は読み取りのみで再照合する。`OLD_ACTIVE` は旧版一致、`V2_OBSERVED` は新版を観測しただけ、`UNKNOWN` は不明。候補がない場合も推測で再固定せず、稼働版・名前空間と監査を別途確認する。初回用 `pin_candidate` は v2 では使えない。

### スマホから通常配信を確認する

1. ブラウザーで GitHub の `photo-backup` → Settings → Secrets and variables → Actions → Variables を開く。Repository variables の `PHOTO_BACKUP_MODE` が `publish` なら再登録は不要。未登録なら配信承認後に New repository variable で登録する。以後は文書だけの更新も配信対象になる。
2. 変数の保存だけでは配信されない。承認済み PR の通常マージ後、Actions で **マージ後の main の SHA** に対応する初回の CI を開く。CodeQL と `verify`・`audit`・`publish` がすべて成功し、`publish` のログに `Version receipt, bindings and anonymous login confirmed` があることを確認する。
3. Cloudflare の `photo-backup` → Deployments で同じ `main <SHA>` の版が 100% 稼働していることを確認する。失敗・スキップ・版の不一致や確認不能時は初期化に進まない。再実行や手動監査では配信できない。

### 利用者の変更と復旧

買い物リストと同じく、前後の空白を拒否し、ASCII の大文字を小文字に変換する。別名やドットを展開しない。正規化後に異なる2人を昇順に並べ、所有者 a と b を割り当てる。AUD とこの配列から得たハッシュが目録名となる。配列を反転しても目録と所有者は変わらない。メールと UUID を B2 キー、目録名、ログに残さない。

Access の検証済み本人情報から得た UUID のハッシュを初回 API 利用時に各枠に固定する。同じメールを使う別 UUID、同一 UUID の別枠利用を拒否する。初回は本人がそれぞれログインし、共有前に両者の目録を確認する。

旧 UUID 配列方式は本番未配信で、移行対象の実データはない。旧目録への自動フォールバックは行わない。メールの実変更や AUD 変更では別目録となり、古い原本や容量予約を引き継がない。変更・復元時はログインと書き込みを止め、旧目録、所有者、本人の同一性、容量、原本を照合してから別途承認した移行を行う。空の目録で運用を再開したり、枠の固定を削除して所有権を移したりしない。共有世代を更新してから本人のみで復元を検証する。

## Data Studio で世帯の目録を初期化する

これは **配信とは別に、消去を承認した管理者だけが行う操作**。通常の配信で目録は消えない。稼働中の `photo-backup` → `HouseholdV2`（置き換え前は `Household`）と両 PIN を維持する。初期化用の環境変数・HTTP API・追加トークンは使わない。

### 対象を特定する

**スマホでの停止条件**　次の手順で現在の世帯の目録 ID を確認できた場合だけ、Data Studio の **Object ID** 欄に貼り付けて全文を照合する。Metrics の名前空間 ID、最近のアクセス時刻、候補が1件だけという情報では特定できない。ID が不明、または画面が狭く対象や SQL 全文を確認できない場合は、Data Studio を操作せず PC での確認まで待つ。ID や画面を共有しない。

1. 新版の配信成功を確認する。本人が正規の Photo Backup を再読み込みし、認証後に一覧取得が成功したら「設定」→「目録 ID」→「目録 ID をコピー」を押す。自動コピーできない場合は欄内の64桁すべてを選択してコピーする。一覧取得時に旧 KV の本人情報が SQL に移る。通常の一覧表示では縮小画像も取得する場合がある。
2. 全端末でアップロードと再試行を止め、リクエストが終わってからアプリ・タブを閉じる。古い画面に表示済みの内容や送信済みの通信は取り消せない。開いたままにすると再取得で本人情報が再登録されることがある。
3. Cloudflare Dashboard → Durable Objects → **photo-backup の HouseholdV2**（置き換え前は Household） → [Data Studio](https://developers.cloudflare.com/durable-objects/observability/data-studio/) を開く。実装 Worker の Editor 以上が必要。対象の Object ID が既知ならそれを、または次の方法で得た **Unique name** を指定する。目録 ID は世帯の Object ID で、名前空間 ID、Worker ID、PIN、Unique name とは異なる。ID 自体にアクセス権はない。照合後はクリップボードから消す。名前と ID を取り違えない。不明なら実行しない。

Unique name は管理者の端末で計算できる。Windows PowerShell で下記を実行し、Worker の変数 `AUD` の値（`sha256:` 付き）と、現在許可されている2つのアドレスを個別に入力する。Access 画面の生の AUD は使わない。入力は履歴に書かず、出力の名前も外部へ送らない。

```powershell
& {
  $ErrorActionPreference = 'Stop'
  function Read-PhotoValue($label) {
    $value = Read-Host $label -AsSecureString
    return [System.Net.NetworkCredential]::new('', $value).Password
  }
  $aud = Read-PhotoValue 'Worker AUD'
  [string[]]$pair = @((Read-PhotoValue 'Email 1').ToLowerInvariant(), (Read-PhotoValue 'Email 2').ToLowerInvariant())
  if ($aud -cnotmatch '^sha256:[0-9a-f]{64}$' -or $pair[0] -eq $pair[1]) { throw 'Check inputs' }
  foreach ($email in $pair) {
    if ($email -notmatch '^[!-~]+@[!-~]+$' -or $email -match '["\\]') { throw 'Check email' }
  }
  [Array]::Sort($pair, [StringComparer]::Ordinal)
  $json = '["photo-catalog-v1","' + $aud + '","' + $pair[0] + '","' + $pair[1] + '"]'
  $sha = [Security.Cryptography.SHA256]::Create()
  try { [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($json))).Replace('-', '').ToLowerInvariant() }
  finally { $sha.Dispose() }
}
```

### 確認、初期化、再確認

Query タブでは毎回入力欄を空にし、実行する1文だけを貼り付ける。まず次の **照会だけ** を実行する。対象はその世帯の1オブジェクトだけ。別の名前・旧設定のオブジェクトには作用しない。テーブルがない、トリガーが1件でない、件数が想定と異なる場合は止める。Data Studio のクエリは監査ログに残り、リクエストや読み書きの利用量に算入される。

```sql
SELECT (SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND name='reset_catalog') AS reset_trigger,
       (SELECT count(*) FROM media WHERE ready=1) AS saved,
       (SELECT count(*) FROM media WHERE ready=0) AS pending,
       (SELECT count(recipient) FROM media) AS shared,
       (SELECT used FROM usage WHERE id=1) AS used_bytes,
       (SELECT count(*) FROM identities) AS identities,
       (SELECT count(*) FROM generation) AS generations;
```

**B2 は別管理。** バケット内の原本、縮小画像、旧バージョン、未完了の分割アップロードを削除しない。目録だけ消すと既存ファイルへの参照を失い、再送で保管料が増える可能性がある。必要な原本の退避とバケットの状態を確認してから、初期化するときだけ次の **1文だけ** を実行する。

```sql
INSERT INTO catalog_reset(confirmation) VALUES ('RESET PHOTO BACKUP');
```

直後、アプリを開く前に先の照会を再実行する。`reset_trigger` だけが1で残りは全て0。応答が途切れた場合も照会を先に行い、再実行しない。全端末でページを再読み込みする。Access の許可設定・ログインセッション・端末の Wi-Fi 設定は維持される。必要なら再ログインし、各人が最初に認証済み API を使うと本人が再固定される。

[ポイントインタイムリカバリ](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) は SQL と同じ DO 内の旧 KV の双方を過去30日間の復元対象とする。初期化は現行データの論理削除であり、復元履歴の消去ではない。復旧時は先に利用を停止し、本人の紐付けと B2 の原本を確認し、未使用の SHARE_EPOCH に更新して旧共有を無効化する。移行後に本人情報を KV だけで判定する旧コードへ戻すと本人の再割当が起こり得るため、そのままロールバックしない。
