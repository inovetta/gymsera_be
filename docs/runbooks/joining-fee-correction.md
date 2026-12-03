# One-time correction: joining fee charged by mistake (NEW-414)

`scripts/correct-wrong-joining-fee.js` corrects two manual enrolments at "Inovetta fitness" /
"Inovetta fitness 1.0" (ESSENTIAL MONTHLY) that were charged Rs 4,000 instead of the collected Rs 2,500.
Run it on the production host (Windows Server / IIS), in Windows PowerShell. Replace `<EMAIL-1>` and
`<EMAIL-2>` with the two members' addresses; they are not stored in the repository.

It writes only to that organization's database. No migration, no new setting, no `npm ci`, no restart.

## 1. Get the script (after `fix/correct-joining-fee` is merged into `main`)

```powershell
Set-Location C:\HostingSpaces\admin\api.gymsera.com\wwwroot
git status
git fetch origin
git log --oneline HEAD..origin/main
git diff --name-only HEAD origin/main -- package.json package-lock.json
```

`git pull` deploys everything the log lists, not only this script. If it lists more than this change,
deploy that first by its own runbook. If the package diff is empty (expected for this change), do not
run `npm ci` / `npm install`.

```powershell
git pull --ff-only origin main
```

## 2. Back up the organization database (and the platform database)

```powershell
$bk = "D:\gymsera-backups\joinfee-414-$(Get-Date -Format 'yyyy-MM-dd-HHmm')"
New-Item -ItemType Directory -Path $bk -Force | Out-Null
$mysqlBin = "C:\Program Files\MySQL\MySQL Server 5.7\bin"
$opts = @("--single-transaction", "--quick", "--routines", "--triggers", "--events", "--hex-blob", "--set-gtid-purged=OFF")

$db = @(& "$mysqlBin\mysql.exe" --defaults-extra-file=C:\gymsera-secure\dump.cnf -N -B gymsera -e "SELECT db_name FROM organizations WHERE organization_name = 'Inovetta fitness' AND status = 'ACTIVE';")
$db.Count   # must be 1
& "$mysqlBin\mysqldump.exe" --defaults-extra-file=C:\gymsera-secure\dump-tenant.cnf @opts $db[0] --result-file="$bk\org.sql"
& "$mysqlBin\mysqldump.exe" --defaults-extra-file=C:\gymsera-secure\dump.cnf @opts gymsera --result-file="$bk\platform.sql"
Select-String -Path "$bk\*.sql" -Pattern "-- Dump completed on" | Select-Object Filename, Line
```

Both files must show `-- Dump completed on`. Stop if not.

## 3. Dry run (writes nothing)

```powershell
node scripts\correct-wrong-joining-fee.js --member <EMAIL-1> --member <EMAIL-2> | Tee-Object "$bk\dry-run.txt"
$LASTEXITCODE
```

Exit code `0`. Check before going on:

- each member: `joining fee charged ... 1500.00`, payment `4000.00`, `WOULD SET payment` `2500.00`;
- each branch line: revenue `would become` exactly 1,500 less per member;
- if a ledger day is CLOSED, the `stored ledger totals now` and `WOULD SET ledger totals` lines.

`REFUSED` (exit `2`) means the data is not what the script expects. Nothing was written; do not edit
rows by hand to make it pass. Send the output for review.

## 4. Apply

```powershell
node scripts\correct-wrong-joining-fee.js --member <EMAIL-1> --member <EMAIL-2> --apply | Tee-Object "$bk\apply.txt"
$LASTEXITCODE
```

Keep `apply.txt`: its `AUDIT` lines hold the old and new values (they are also rows in `audit_logs`).
Run the dry run once more: it must say `ALREADY CORRECTED` for both and `Nothing to change.`
Then check the branch dashboard in the app.

If the result is wrong, restore `$bk\org.sql` (this also undoes everything recorded since the backup).
