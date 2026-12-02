# Production Deploy & Migration `033` Runbook — My Committee (`feat/my-committee`)

> **Target host:** Windows Server / IIS (`iisnode`) + MySQL 5.7, API folder `C:\HostingSpaces\admin\api.gymsera.com\wwwroot`.
> **Rules:** Never put passwords in commands or terminal output (use `C:\gymsera-secure\dump.cnf` and `dump-tenant.cnf` as in `docs/RELEASE_1_1_RUNBOOK.md`). Never use PowerShell `>` redirection for `mysqldump` (writes UTF-16). Never stop/recycle IIS app pools and never run `iisreset`.

---

## Duration & Locking

- **What `033_create_committee_tables` does:** Creates three brand-new, empty tenant tables (`committees`, `committee_rounds`, `committee_payments`) with `CREATE TABLE IF NOT EXISTS` and records version `33` in `schema_migrations`.
- **Duration:** ~50–150 ms per organization database (~1 second total for a typical batch of tenants; a few seconds for 50+ tenants).
- **Locks:** **Zero locks on any existing table** (`organizations`, `businesses`, `branches`, `users`, `subscriptions`, `invoices`, `transactions`, `ledger_entries`, `payouts`, `audit_logs`, etc.). Only metadata creation on the three brand-new tables themselves; live gym traffic is unblocked.

---

## Exact Windows PowerShell Commands (Run in This Exact Order)

Open an elevated **Windows PowerShell** prompt in the API folder:

```powershell
Set-Location C:\HostingSpaces\admin\api.gymsera.com\wwwroot
```

### 1. Free disk check

```powershell
Get-PSDrive C, D | Format-Table Name, @{N='FreeGB';E={[math]::Round($_.Free/1GB,2)}}, @{N='UsedGB';E={[math]::Round($_.Used/1GB,2)}}
```

Confirm `D:` has at least **2× total DB size** free for `D:\gymsera-backups\` (`033` itself creates empty tables requiring < 1 MB).

### 2. Backup (existing `C:\gymsera-secure\*.cnf` + `mysqldump.exe` method — no passwords in text)

Backups go to **`D:\gymsera-backups\committee-033-YYYY-MM-DD-HHmm\`**:

```powershell
$bk = "D:\gymsera-backups\committee-033-$(Get-Date -Format 'yyyy-MM-dd-HHmm')"
New-Item -ItemType Directory -Path $bk -Force | Out-Null
$mysqlBin = "C:\Program Files\MySQL\MySQL Server 5.7\bin"
$opts = @("--single-transaction", "--quick", "--routines", "--triggers", "--events", "--hex-blob", "--set-gtid-purged=OFF")

& "$mysqlBin\mysql.exe" --defaults-extra-file=C:\gymsera-secure\dump.cnf -N -B gymsera -e "SELECT DISTINCT db_name FROM organizations WHERE db_name IS NOT NULL AND db_name <> '' ORDER BY db_name;" | Set-Content -Encoding ASCII "$bk\org-dbs.txt"

& "$mysqlBin\mysqldump.exe" --defaults-extra-file=C:\gymsera-secure\dump.cnf @opts gymsera --result-file="$bk\platform.sql"

Get-Content "$bk\org-dbs.txt" | Where-Object { $_ -ne '' } | ForEach-Object {
  & "$mysqlBin\mysqldump.exe" --defaults-extra-file=C:\gymsera-secure\dump-tenant.cnf @opts $_ --result-file="$bk\org-$_.sql"
}

Get-ChildItem "$bk\*.sql" | Select-Object Name, Length
Select-String -Path "$bk\*.sql" -Pattern "-- Dump completed on" | Select-Object Filename, Line
```

Stop and fix before continuing if any database dump lacks `-- Dump completed on`.

### 3. Check `git status`

```powershell
git status
```

Confirm a clean working tree (on `main`).

### 4. Fetch

```powershell
git fetch origin
```

### 5. Package-diff check (skip `npm ci` / `npm install` when unchanged)

```powershell
$pkgDiff = git diff --name-only HEAD origin/main -- package.json package-lock.json
$pkgDiff
```

- **If `$pkgDiff` is empty (expected for `feat/my-committee`):** **Skip `npm ci` and `npm install` completely.** Running `npm ci` unnecessarily previously broke production (`EPERM` when `iisnode` holds native `.node` files such as `bcrypt.node` open).
- **Only if `$pkgDiff` lists `package.json` or `package-lock.json`:** touch `web.config` first, wait 15 seconds so `iisnode` releases `bcrypt.node`, then run `npm ci --omit=dev`:
  ```powershell
  if ($pkgDiff) { (Get-Item .\web.config).LastWriteTime = Get-Date; Start-Sleep -Seconds 15; npm ci --omit=dev }
  ```

### 6. Pull

```powershell
git pull --ff-only origin main
git rev-parse HEAD
```

### 7. Migration dry-run (`033_create_committee_tables`)

```powershell
node src\scripts\run-tenant-migrations.js --dry-run
```

Confirm exit code `0` (`$LASTEXITCODE -eq 0`), zero writes, and every active tenant lists `WOULD RUN 1 migration(s): 033_create_committee_tables` (or `UP TO DATE`).

### 8. Real migration run

```powershell
node src\scripts\run-tenant-migrations.js
```

Confirm `Failed: 0` in the report.

### 9. Schema check

```powershell
node src\scripts\run-tenant-migrations.js --check
```

Confirm exit code `0` and output `OK: every tenant database is at the target.`

### 10. Restart (touch `web.config` ONLY — never stop/recycle IIS app pools, never `iisreset`)

```powershell
(Get-Item .\web.config).LastWriteTime = Get-Date
```

Wait ~5–10 seconds, then verify health:

```powershell
Invoke-RestMethod -Uri "https://api.gymsera.com/api/v1/health/tenant-schema" | ConvertTo-Json -Depth 4
```

Confirm HTTP `200`, `targetVersion: 33`, and zero behind/failed tenants.

### 11. Reminder cron scheduling (`committee-reminders`)

Check how `SCHEDULED_JOBS` is set in `.env`:

```powershell
Select-String -Path .env -Pattern 'SCHEDULED_JOBS'
```

- **When `SCHEDULED_JOBS=external` (production IIS configuration per `docs\runbooks\scheduled-jobs.md` and `docs\RELEASE_1_1_RUNBOOK.md`):**
  In-process `node-cron` jobs in `server.js` are off because IIS stops idle `iisnode` workers. Schedule `committee-reminders` in Windows Task Scheduler (runs hourly at `:15`):

  ```powershell
  node src\scripts\run-scheduled-job.js committee-reminders
  schtasks /Create /TN "GymsEra\committee-reminders" /SC HOURLY /MO 1 /ST 00:15 /RU "<service account>" /RP * /TR "cmd /c cd /d C:\HostingSpaces\admin\api.gymsera.com\wwwroot && node src\scripts\run-scheduled-job.js committee-reminders >> logs\scheduled-committee.log 2>&1"
  ```

  In Task Scheduler (`taskschd.msc`), set **"Run whether user is logged on or not"** and **"Do not start a new instance"**.
- **If `SCHEDULED_JOBS` is unset or `in-process`:** `server.js` automatically schedules `committee-reminders` in-process at `COMMITTEE_REMINDERS_CRON` (default `15 * * * *`), though Task Scheduler (`SCHEDULED_JOBS=external`) is recommended on IIS so quiet hours do not miss notifications. Both share the `cron:committee-reminders` DB lock and `due_soon_notified_at` / `due_today_notified_at` atomic claims, so duplicate reminders cannot occur.

