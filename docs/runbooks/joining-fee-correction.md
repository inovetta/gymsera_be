# One-time correction: joining fee charged by mistake (NEW-414)

`scripts/correct-wrong-joining-fee.js` corrects two manual enrolments that were charged Rs 4,000
instead of the collected Rs 2,500. Where they are on production:

| | |
|---|---|
| Organization | "Inovetta", code `ORG-377A4AE0`, ACTIVE |
| Tenant database | `gymsera_org_377a4ae0` |
| Business / branch | "Inovetta fitness" / "Inovetta fitness 1.0" (ESSENTIAL MONTHLY) |

The script finds the organization by `--organization-code` (NEW-415) and checks the business and
branch names inside its database. Run it on the production host (Windows Server / IIS), in Windows
PowerShell. Replace `<EMAIL-1>` and `<EMAIL-2>` with the two members' addresses; they are not stored in
the repository.

It writes only to that organization's database. No migration, no new setting, no `npm ci`, no restart.

## 1. Get the script (after `fix/correct-joining-fee-org-code` is merged into `main`)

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

Production has no `D:` drive and one options file, `C:\gymsera-secure\dump.cnf`, used for both.

```powershell
$bk = "C:\gymsera-backups\joinfee-414-$(Get-Date -Format 'yyyy-MM-dd-HHmm')"
New-Item -ItemType Directory -Path $bk -Force | Out-Null
$mysqlBin = "C:\Program Files\MySQL\MySQL Server 5.7\bin"
$opts = @("--single-transaction", "--quick", "--routines", "--triggers", "--events", "--hex-blob", "--set-gtid-purged=OFF")

& "$mysqlBin\mysqldump.exe" --defaults-extra-file=C:\gymsera-secure\dump.cnf @opts gymsera_org_377a4ae0 --result-file="$bk\org.sql"
& "$mysqlBin\mysqldump.exe" --defaults-extra-file=C:\gymsera-secure\dump.cnf @opts gymsera --result-file="$bk\platform.sql"
Get-ChildItem "$bk\*.sql" | Select-Object Name, Length
Select-String -Path "$bk\*.sql" -Pattern "-- Dump completed on" | Select-Object Filename, Line
```

Both files must show `-- Dump completed on`. Stop if not.

## 3. Dry run (writes nothing)

```powershell
node scripts\correct-wrong-joining-fee.js --organization-code ORG-377A4AE0 --member <EMAIL-1> --member <EMAIL-2> | Tee-Object "$bk\dry-run.txt"
$LASTEXITCODE
```

Exit code `0`. Check before going on:

- the first lines name organization `ORG-377A4AE0`, and each member is `found at` the business and branch above;
- each member: `joining fee charged ... 1500.00`, payment `4000.00`, `WOULD SET payment` `2500.00`;
- each branch line: revenue `would become` exactly 1,500 less per member;
- if a ledger day is CLOSED, the `stored ledger totals now` and `WOULD SET ledger totals` lines.

`REFUSED` (exit `2`) means the data is not what the script expects. Nothing was written; do not edit
rows by hand to make it pass. Send the output for review.

## 4. Apply

```powershell
node scripts\correct-wrong-joining-fee.js --organization-code ORG-377A4AE0 --member <EMAIL-1> --member <EMAIL-2> --apply | Tee-Object "$bk\apply.txt"
$LASTEXITCODE
```

Keep `apply.txt`: its `AUDIT` lines hold the old and new values (they are also rows in `audit_logs`).
Run the dry run once more: it must say `ALREADY CORRECTED` for both and `Nothing to change.`
Then check the branch dashboard in the app.

If the result is wrong, restore `$bk\org.sql` (this also undoes everything recorded since the backup).
