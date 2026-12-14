# Isolated assessment E2E workspace

| Resource | Existing workspace | E2E workspace |
| --- | --- | --- |
| Frontend | `http://127.0.0.1:5173` | `http://127.0.0.1:5174` |
| PostgreSQL and pg-boss | Existing `DATABASE_URL` | Native PostgreSQL 17, `127.0.0.1:5432/email_intelligence_e2e` |
| Quarantine | Existing `QUARANTINE_DIR` | `server/.e2e/quarantine` |
| Processing manifests and recovery files | `server/.data` | `server/.e2e/artifacts` |
| Versioned S3 objects | Existing profile and `originals/` | Dedicated `email-to-answer-e2e` AWS profile and `e2e-assessment/originals/` |

The E2E profile uses the same application and worker with separate state. The UI shows **E2E test workspace** when the test API responds. ClamAV, validation, and readiness checks run as usual. Local Docling and Ollama services can be shared.

## 1. Create the test database

Use your running native PostgreSQL 17 service, with pgvector installed on the server. Run this from PowerShell and enter the local PostgreSQL administrator password when prompted.

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\initialize-e2e.ps1 -AdminUser postgres
```

If PostgreSQL is installed in a different location, pass its full `psql.exe` path with `-PsqlPath`. The initializer uses the `postgres` maintenance database to create `email_intelligence_e2e` and a dedicated `email_e2e` login. It enables `vector` in the test database, then uses the test login to apply the existing Prisma migrations and install the schema for `ChunkEmbedding`, `AnswerRun`, and the current financial metadata columns. The verifier checks the application tables and columns, `vector(768)`, the cosine HNSW index, answer history, and that `uploadedEmails` is zero. Keep your existing `.env`. The E2E API, worker, and Prisma CLI get their database credentials from the same test profile.

Rerunning setup on a test database with uploads stops with an error and keeps its data. Upload deduplication is scoped to the selected database.

## 2. Configure an authorized S3 test target

Use a private, versioned bucket approved to hold the original assessment EML. Obtain AWS access under the dedicated CLI profile `email-to-answer-e2e`. Ask the AWS administrator to grant the following identity policy to that test principal, substituting the approved bucket name. Keep the principal's permissions limited to this policy. Version-specific read access is needed for attachment verification and PDF citations. [AWS S3 authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_s3.html)

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:GetBucketVersioning",
      "Resource": "arn:aws:s3:::APPROVED-BUCKET"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion"],
      "Resource": "arn:aws:s3:::APPROVED-BUCKET/e2e-assessment/originals/*"
    },
    {
      "Effect": "Deny",
      "Action": ["s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"],
      "NotResource": "arn:aws:s3:::APPROVED-BUCKET/e2e-assessment/originals/*"
    },
    {
      "Effect": "Deny",
      "Action": ["s3:DeleteObject", "s3:DeleteObjectVersion"],
      "Resource": "arn:aws:s3:::APPROVED-BUCKET/e2e-assessment/originals/*"
    }
  ]
}
```

Configure the named AWS profile using your organization's approved method. For IAM Identity Center, use these commands and select the assigned test role.

```powershell
aws.exe configure sso --profile email-to-answer-e2e
aws.exe sso login --profile email-to-answer-e2e
```

Then verify the identity and save the tested bucket and region for both the API and worker.

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
aws.exe sts get-caller-identity --profile email-to-answer-e2e --no-cli-pager
$bucket = Read-Host 'Approved private S3 bucket name'
$region = Read-Host 'AWS region of the bucket'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\configure-e2e-s3.ps1 -Bucket $bucket -Region $region
```

The configuration script checks bucket versioning with the named AWS profile and saves the bucket and region in `server/.e2e/s3.json`. The API and worker get their credentials directly from that profile.

## 3. Start the test worker, API, and frontend

Start local Docling and Ollama using your existing setup. For native Windows Docling, set `USE_HUB_KERNELS=0` in the Docling startup session before using Granite Vision. [Windows Docling startup](../README.md#start-or-restart-docling-on-windows)

The earlier `renewal-ticket.eml` scan failed before ClamAV ran because its quarantined file was missing. The E2E API and worker share the absolute `server/.e2e/quarantine` path. Run the tiny synthetic fixture through the application scanner in that directory before starting the test worker.

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
$env:EMAIL_WORKSPACE_PROFILE = 'e2e'
npx.cmd ts-node src/scripts/check-e2e-clamav.ts
if ($LASTEXITCODE -ne 0) { throw 'ClamAV preflight failed. Resolve it before uploading the original EML.' }
$env:ALLOW_S3_UPLOAD = 'true'
$env:PIPELINE_VISUAL_EXTRACTION = 'false'
$env:PIPELINE_PAGE_RECOVERY = 'false'
Invoke-RestMethod 'http://127.0.0.1:5001/health'
Invoke-RestMethod 'http://127.0.0.1:11434/api/tags' |
  Select-Object -ExpandProperty models |
  Select-Object name
npm.cmd run worker
```

The example runs the main pipeline. To include optional local visual extraction and page recovery in this run, set the two `PIPELINE_…` flags to `true` before starting the test worker.

In another PowerShell window, start the test frontend and its managed API.

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\client'
$env:EMAIL_WORKSPACE_PROFILE = 'e2e'
npm.cmd run dev -- --port 5174 --strictPort --open
```

## 4. Upload and verify from scratch

At `http://127.0.0.1:5174`, confirm the header says **E2E test workspace** and **Uploaded emails** is empty. Prepare the original file path for the browser file picker.

```powershell
$originalEml = (Resolve-Path -LiteralPath (Read-Host 'Full path to the original assessment EML')).Path
Set-Clipboard -Value $originalEml
```

1. Click **Upload email**, choose the original EML, and submit. The test workspace should open a new email ID. Copy that ID from the browser's `?email=` address.
2. Watch the **Processing status** card and the test worker terminal. The worker scans the EML and attachments, commits versioned storage, and processes the PDF from the start. Counts should build from zero. If a scan fails, check ClamAV and its signatures before continuing.
3. When the card says **Ready for questions**, submit a question, open its citations, and check **History**. A **Review required** validation report can remain visible when retrieval is eligible. Answer coverage and warnings depend on the new run's evidence.

To verify the committed index after processing, use the new test email ID.

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
$env:EMAIL_WORKSPACE_PROFILE = 'e2e'
$emailId = Read-Host 'Email ID from the test workspace browser address'
npx.cmd ts-node src/scripts/test-answer-readiness.ts $emailId
```

Expect `READY` from the readiness check. The test worker logs the `e2e-assessment/originals/` keys as it verifies the stored files.

## Switch back to the existing workspace

If your existing workspace is still running, open `http://127.0.0.1:5173`. To launch it again, use a new PowerShell window.

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\client'
$env:EMAIL_WORKSPACE_PROFILE = 'existing'
npm.cmd run dev -- --port 5173 --strictPort --open
```

Start the existing worker only if it is stopped. Use its original environment in a separate terminal.

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
$env:EMAIL_WORKSPACE_PROFILE = 'existing'
npm.cmd run worker
```

Stop the test frontend and worker using Ctrl+C in their own terminals when finished. The native PostgreSQL service can keep running for both databases.
