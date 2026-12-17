$ErrorActionPreference = "Stop"
$SqlDir = Resolve-Path (Join-Path $PSScriptRoot "..\database\sql")
$MysqlExe = "C:\Program Files\MySQL\MySQL Server 8.0\bin\mysql.exe"

if (-not (Test-Path $MysqlExe)) {
    Write-Error "mysql.exe not found at: $MysqlExe"
    exit 1
}

# 1. Prompt for database schema name and connection details
$DbName = Read-Host "Enter database schema name to create"
if ([string]::IsNullOrWhiteSpace($DbName) -or $DbName -notmatch '^[a-zA-Z0-9_]+$') {
    Write-Error "Schema name must be non-empty and contain only letters, numbers, and underscores."
    exit 1
}

$DbHost = Read-Host "MySQL host [127.0.0.1]"
if ([string]::IsNullOrWhiteSpace($DbHost)) { $DbHost = "127.0.0.1" }

$DbPort = Read-Host "MySQL port [3306]"
if ([string]::IsNullOrWhiteSpace($DbPort)) { $DbPort = "3306" }

$DbUser = Read-Host "MySQL user [root]"
if ([string]::IsNullOrWhiteSpace($DbUser)) { $DbUser = "root" }

$SecurePass = Read-Host "MySQL password" -AsSecureString
$BSTR = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecurePass)
$env:MYSQL_PWD = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($BSTR)
[System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($BSTR)

# 2. Load all .sql files from the directory
$Files = Get-ChildItem -Path $SqlDir -Filter "*.sql" -File | Sort-Object Name
if ($Files.Count -eq 0) {
    Write-Error "No .sql files found in: $SqlDir"
    exit 1
}

try {
    # 3. Create database schema
    Write-Host "Creating schema '$DbName' (if not exists)..."
    & $MysqlExe -h $DbHost -P $DbPort -u $DbUser -e "CREATE DATABASE IF NOT EXISTS ``$DbName`` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
    if ($LASTEXITCODE -ne 0) { throw "Failed to create schema." }

    # 4. Execute each SQL file
    foreach ($file in $Files) {
        Write-Host "Executing $($file.Name)..."
        Get-Content $file.FullName -Raw | & $MysqlExe -h $DbHost -P $DbPort -u $DbUser $DbName
        if ($LASTEXITCODE -ne 0) { throw "Failed while executing $($file.Name)." }
    }

    Write-Host "Done! Executed $($Files.Count) SQL file(s) into schema '$DbName'." -ForegroundColor Green
}
finally {
    Remove-Item Env:MYSQL_PWD -ErrorAction SilentlyContinue
}