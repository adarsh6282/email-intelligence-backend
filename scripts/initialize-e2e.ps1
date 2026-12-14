param(
    [string]$AdminUser = 'postgres',
    [string]$PsqlPath = (Join-Path $env:ProgramFiles 'PostgreSQL\17\bin\psql.exe')
)

$ErrorActionPreference = 'Stop'
$serverRoot = Split-Path -Parent $PSScriptRoot
$passwordPath = Join-Path $serverRoot '.e2e\postgres-password.txt'
if (!(Test-Path -LiteralPath $PsqlPath -PathType Leaf)) { throw 'Pass the PostgreSQL 17 psql.exe path using -PsqlPath.' }

$previousProfile = $env:EMAIL_WORKSPACE_PROFILE
$previousPassword = $env:PGPASSWORD
$previousBootstrapPassword = $env:EMAIL_E2E_BOOTSTRAP_PASSWORD
$connection = @('-X', '-w', '-h', '127.0.0.1', '-p', '5432', '-v', 'ON_ERROR_STOP=1')
Push-Location $serverRoot
try {
    if (!$env:PGPASSWORD) {
        $adminPassword = Read-Host 'Password for the local PostgreSQL administrator' -AsSecureString
        $env:PGPASSWORD = [Net.NetworkCredential]::new('', $adminPassword).Password
    }
    if (!(Test-Path -LiteralPath $passwordPath -PathType Leaf)) {
        New-Item -ItemType Directory -Path (Split-Path -Parent $passwordPath) -Force | Out-Null
        $password = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
        Set-Content -LiteralPath $passwordPath -Value $password -Encoding Ascii
    }
    $password = (Get-Content -LiteralPath $passwordPath -Raw).Trim()
    if ($password -cnotmatch '^[0-9a-f]{64}$') { throw 'Invalid E2E database password file.' }
    $env:EMAIL_E2E_BOOTSTRAP_PASSWORD = $password
    & $PsqlPath @connection -U $AdminUser -d postgres -f 'prisma/e2e-native-bootstrap.sql'
    if ($LASTEXITCODE -ne 0) { throw 'Native PostgreSQL E2E provisioning failed.' }
    $env:EMAIL_E2E_BOOTSTRAP_PASSWORD = $previousBootstrapPassword

    $env:PGPASSWORD = $password
    $testConnection = $connection + @('-U', 'email_e2e', '-d', 'email_intelligence_e2e')
    @'
DO $$
BEGIN
    IF to_regclass('public."Email"') IS NOT NULL THEN
        IF EXISTS (SELECT FROM public."Email") THEN
            RAISE EXCEPTION 'The test database already contains uploaded emails';
        END IF;
    END IF;
END
$$;
'@ | & $PsqlPath @testConnection
    if ($LASTEXITCODE -ne 0) { throw 'The test database must be accessible and contain zero uploaded emails. No records were removed.' }

    $env:EMAIL_WORKSPACE_PROFILE = 'e2e'
    & npx.cmd prisma migrate deploy
    if ($LASTEXITCODE -ne 0) { throw 'E2E Prisma migration failed.' }
    & $PsqlPath @testConnection -f 'prisma/e2e-runtime-schema.sql'
    if ($LASTEXITCODE -ne 0) { throw 'E2E runtime schema setup failed.' }
    & npx.cmd prisma migrate status
    if ($LASTEXITCODE -ne 0) { throw 'E2E Prisma migration verification failed.' }
    & npx.cmd ts-node src/scripts/verify-e2e-schema.ts
    if ($LASTEXITCODE -ne 0) { throw 'E2E schema verification failed.' }
} finally {
    $env:EMAIL_WORKSPACE_PROFILE = $previousProfile
    $env:PGPASSWORD = $previousPassword
    $env:EMAIL_E2E_BOOTSTRAP_PASSWORD = $previousBootstrapPassword
    Pop-Location
}
