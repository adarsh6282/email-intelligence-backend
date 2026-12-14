param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$')]
    [string]$Bucket,
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-z]{2}(?:-[a-z]+)+-\d+$')]
    [string]$Region
)

$ErrorActionPreference = 'Stop'
$profile = 'email-to-answer-e2e'
$versioning = & aws.exe --profile $profile --region $Region --no-cli-pager s3api get-bucket-versioning `
    --bucket $Bucket --query Status --output text
if ($LASTEXITCODE -ne 0 -or $versioning -ne 'Enabled') {
    throw 'The E2E AWS profile must have access to a versioned test bucket.'
}

$directory = Join-Path (Split-Path -Parent $PSScriptRoot) '.e2e'
New-Item -ItemType Directory -Path $directory -Force | Out-Null
@{ bucket = $Bucket; region = $Region } | ConvertTo-Json -Compress |
    Set-Content -LiteralPath (Join-Path $directory 's3.json') -Encoding Ascii
Write-Output "E2E S3 prefix configured at s3://$Bucket/e2e-assessment/originals/"
