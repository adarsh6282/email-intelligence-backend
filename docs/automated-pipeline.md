# Step 32 backend pipeline

Use the [isolated E2E workspace](e2e-workspace.md) to upload the original assessment EML again with a clean database and separate storage.

## Complete supplemental evidence for the existing assessment

Keep local Docling and Ollama available and run this from PowerShell. The command explicitly enables both optional stages for this run.

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
$env:EMAIL_WORKSPACE_PROFILE = 'existing'
npx.cmd ts-node src/scripts/resume-supplemental-evidence.ts 06851e74-35aa-4014-903f-b320097b55f8 --expected-pages 254 --expected-batches 51 --max-visual-pages 72 --max-recovery-pages 8
```

The command accepts a READY job and verifies the existing batches, Financial V6, primary chunk manifest, and original embedding manifest. It then runs Granite Vision only on picture pages without a verified completion. OCR recovery uses one zero-additional-rotation, contrast-enhanced variant per eligible page and applies the configured renderer cap. The resumed output keeps eligible, source-validated OCR alternatives as review-only retrieval material. Attempts with weak or unverifiable output remain flagged, as do the original quality warnings. Chart rows remain review evidence.

The command reuses the primary narrative, table, and email chunks and copies their verified vectors when the content and model match. It builds a separate index for updated picture references, chart rows, and accepted OCR alternatives. After full read-back, it publishes the validation report and marks the same job READY in one database transaction. The active index revision changes cache identity. Older answers remain available in history.

An interrupted run leaves the job at INDEXING with a supplemental checkpoint. Rerun the same command to reuse completed attempts and resume indexing. Start the current API code if an older server is running, then refresh **Processing status**.

The worker and supplemental command record visual attempts and the latest failure on each page. An explicit HTTP 429 can trigger one retry, with a maximum of two attempts for the same page and extraction inputs. A timeout or interrupted request leaves the page flagged for review. Preparation continues with the other pages, and validation can publish the document with a missing-visual warning when its blocking checks pass.

The worker advances from clean, versioned storage through PDF inspection, extraction, normalization, quality, configured visuals and recovery, Financial V6, thread reconstruction, validation, chunks, embeddings, and committed index verification. A verified index is required for `READY`. Review flags and calculation restrictions stay in effect.

The worker and explicit resume command share a per-email PostgreSQL lease. PgBoss retries interrupted work with a bounded retry policy and heartbeat. A conflicting committed hash, scope, or revision blocks readiness. Existing V6 manifests retain their original verification algorithm. New V6 manifests identify the primary-source algorithm, which derives its input in memory from that document's normalized cells. A verified document with no data cells can have an empty financial revision.

## Retry a Granite Vision initialization failure

Restart the existing Docling process with `USE_HUB_KERNELS=0` in its PowerShell session, then check `/health` from a second terminal. [Windows Docling startup](../README.md#start-or-restart-docling-on-windows)

From `server`, run the supplemental command for an already prepared document. This example targets physical page 48 of the 254-page assessment with 51 primary batches. Use the email ID and committed counts for the document you are repairing. For several pages, pass a comma-separated list such as `'48,52'`.

```powershell
$env:EMAIL_WORKSPACE_PROFILE = 'existing'
$emailId = Read-Host 'Email ID'
npx.cmd --no-install ts-node src/scripts/resume-supplemental-evidence.ts $emailId --expected-pages 254 --expected-batches 51 --retry-granite-init-pages 48
```

The command gives each selected page one extra attempt when its saved Granite failure identifies missing Triton. If the saved error is only HTTP 500 or a generic Docling conversion failure, add `--confirm-granite-init-from-logs` after confirming the Liger/Triton initialization failure for every selected legacy page in the Docling logs. A failed or interrupted retry uses up that extra attempt. Keep the original visual preset and revision so the command can find the stored attempt.

The retry verifies the committed primary extraction and preserves successful visual records. It submits only eligible selected pages to Granite Vision and skips OCR recovery. Successful new evidence goes through the normal supplemental validation and index activation, with reuse of the verified primary embeddings. Check `missingVisualPages` in the result for any pages that still need review.

## Start or restart locally

Stop an existing backend and worker with Ctrl+C in their respective terminals. Use trusted local configuration for PostgreSQL, malware scanning, and the private versioned S3 bucket. In the backend PowerShell window:

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
$env:LOCAL_ANSWER_API_TOKEN = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
$env:LOCAL_ANSWER_API_TOKEN  # Copy privately for the test terminal.
npx.cmd ts-node src/server.ts
```

In the worker PowerShell window, set the S3 flag only when uploads to the configured private bucket are authorized:

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
$env:ALLOW_S3_UPLOAD = 'true'
$env:PIPELINE_VISUAL_EXTRACTION = 'false'
$env:PIPELINE_PAGE_RECOVERY = 'false'
npm.cmd run worker
```

Set either optional extraction flag to `true` to enable that phase for documents that still need preparation. Page recovery remains review evidence. Existing ready artifacts are verified as committed. Without authorized S3 storage, ingestion can stop at `SCANNED_CLEAN`.

## Check dependencies and the assessment document

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
Invoke-RestMethod 'http://127.0.0.1:5001/health'
Invoke-RestMethod 'http://127.0.0.1:11434/api/tags' | Select-Object -ExpandProperty models | Select-Object name,digest
$assessmentId = '37af6317-77bb-43f2-a6ce-74a52fb4bad5'
npx.cmd ts-node src/scripts/test-answer-readiness.ts $assessmentId
```

The readiness command is read-only and verifies stored artifacts without model inference. For an interrupted or previously stored email, explicitly resume under the worker's lease:

```powershell
$resumeId = Read-Host 'Email ID to resume'
npx.cmd ts-node src/scripts/resume-document-pipeline.ts $resumeId
```

## Upload a clean synthetic email and poll committed status

From a third PowerShell window:

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
$api = 'http://127.0.0.1:3000/api/emails'
$localToken = Read-Host 'Paste the local API bearer token'
$headers = @{ Authorization = "Bearer $localToken" }
$fixture = (Resolve-Path 'tests\fixtures\synthetic\renewal-ticket.eml').Path
$upload = curl.exe -fsS -H "Authorization: Bearer $localToken" -F "file=@$fixture" "$api/upload" | ConvertFrom-Json
$newEmailId = $upload.data.emailId
do {
  $progress = (Invoke-RestMethod -Uri "$api/$newEmailId/status" -Headers $headers).data
  $progress | Select-Object status,extractedPages,totalPages,normalizedBatches,generatedChunks,indexedChunks,reviewIssueCount,retrievalEligible,error
  if ($progress.status -in 'READY','FAILED','INFECTED','SCAN_FAILED') { break }
  Start-Sleep -Seconds 5
} while ($true)
$progress
```

Progress is based on committed database records. With storage disabled, use a single status request to confirm `SCANNED_CLEAN` instead of waiting for downstream preparation.

## Ask and verify answers

```powershell
function Ask-Email([string]$id,[string]$question) {
  $body = @{ question = $question } | ConvertTo-Json -Compress
  Invoke-RestMethod -Uri "$api/$id/ask" -Headers $headers -Method Post -ContentType 'application/json' -Body $body
}

$assessmentId = '37af6317-77bb-43f2-a6ce-74a52fb4bad5'
$answer = Ask-Email $assessmentId 'What was the total managed expenditure?'
Invoke-RestMethod -Uri "$api/$assessmentId/answers?limit=10&offset=0" -Headers $headers
if ($answer.answerId) {
  Invoke-RestMethod -Uri "$api/$assessmentId/answers/$($answer.answerId)" -Headers $headers
}
Ask-Email $assessmentId 'What is the latest submission deadline and has approval been granted?'
Ask-Email $assessmentId 'Define total managed expenditure.'
Ask-Email $assessmentId 'How much did HM Treasury spend on lunar colonisation?'
Ask-Email $assessmentId 'Calculate the difference in Departmental Group net expenditure after tax between 2024-25 and restated 2023-24.'
```

The definition request exercises Qwen3 narrative selection when a supported excerpt is found. The calculation request can return individual source amounts with a restriction.

## API contracts

All routes require an explicitly configured bearer token and a loopback connection. The token belongs in local operator tooling, outside frontend source and build artifacts. TypeScript contracts are in `src/types/email-pipeline.types.ts` and `src/types/answer.types.ts`.

| Route under `/api/emails` | Request | Response |
| --- | --- | --- |
| `POST /upload` | Multipart field `file` with an EML | 202, `{ success, data: { emailId, fileId, jobId, status, sha256 } }` |
| `GET /?limit=20&offset=0` | Optional pagination | `{ success, data: { emails, nextOffset, maxUploadBytes } }` |
| `GET /:emailId` | Email UUID | `{ success, data: EmailDetails }` |
| `GET /:emailId/status` | Email UUID | `{ success, data: ProcessingProgress }` |
| `POST /:emailId/ask` | JSON `{ question }` | `AnswerResponse` |
| `GET /:emailId/answers?limit=10&offset=0` | Optional pagination | `{ answers, nextOffset }` |
| `GET /:emailId/answers/:answerId` | Scoped answer UUID | `AnswerResponse` |
| `GET /:emailId/attachments/:attachmentId/pdf` | Scoped attachment UUID | Validated private PDF bytes served by the backend |
| `GET /:emailId/sources/:sourceId` | Scoped SourceUnit UUID | `{ success, data }` with raw text and physical-page provenance |
| `GET /:emailId/thread-segments/:segmentId` | Scoped thread segment UUID | `{ success, data }` with exact segment and attribution fields |

```powershell
Invoke-RestMethod -Uri "$api/$assessmentId" -Headers $headers
$citation = $answer.citations | Select-Object -First 1
if ($citation.sourceUnitIds.Count) {
  Invoke-RestMethod -Uri "$api/$assessmentId/sources/$($citation.sourceUnitIds[0])" -Headers $headers
  Invoke-WebRequest -Uri "$api/$assessmentId/attachments/$($citation.attachmentId)/pdf" -Headers $headers -OutFile '.data\cited-document.pdf'
}
```

The automated path expects one supported PDF and usable plain-text email. Live storage, scanner, Docling, Ollama and worker checkpoint behavior require the manual run above. Local operator authorization is the current security boundary.
