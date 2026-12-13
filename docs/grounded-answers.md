# Step 31 grounded answers

The diagnostic CLI and API use the Step 30.1 retrieval pipeline. The server constructs financial claims directly from verified source assertions and uses the persisted current thread for explicit deadline and approval facts. The local `qwen3:4b` model selects narrative evidence when needed. Verification preserves original source wording, numeric offsets, scope, period, currency and scale. Equivalent monetary formatting can validate, and the response still uses the source form. Failed, missing or conflicting evidence stays visible in the response status and diagnostics.

## Manual CLI verification

From PowerShell, with the existing PostgreSQL database and local Ollama running:

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
$emailId = '37af6317-77bb-43f2-a6ce-74a52fb4bad5'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

npx.cmd ts-node src/scripts/test-answer.ts $emailId "What was the total managed expenditure?" --details
npx.cmd ts-node src/scripts/test-answer.ts $emailId "Compare Departmental Group net expenditure after tax in 2024-25 and restated 2023-24."
npx.cmd ts-node src/scripts/test-answer.ts $emailId "What was GDP growth?"
npx.cmd ts-node src/scripts/test-answer.ts $emailId "What was CPI inflation?"
npx.cmd ts-node src/scripts/test-answer.ts $emailId "What is the final email deadline and is the review approved?"
npx.cmd ts-node src/scripts/test-answer.ts $emailId "How much did HM Treasury spend on lunar colonisation?"
npx.cmd ts-node src/scripts/test-answer.ts $emailId "Calculate the difference between Departmental Group net expenditure after tax in 2024-25 and restated 2023-24."
npx.cmd ts-node src/scripts/test-answer.ts $emailId "What was the total managed expenditure?" --bypass-cache --verify-persistence --output ".data\answer-$stamp.json"
```

The final command checks that the newly persisted answer can be fetched through the same scoped repository. The flags preserve the normal cache and write a separate diagnostic history entry and local report. `modelCalls` counts generation invocations, excluding model identity checks and internal transport retries.

## Local API verification

The application currently has no per-user authorization. These routes are disabled by default and available only to loopback connections with an explicitly configured local bearer token. Production mode disables them. The token authorizes the local operator to access existing emails through these routes. Keep it out of frontend code and shared logs.

In one PowerShell window:

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
$env:LOCAL_ANSWER_API_TOKEN = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
$env:LOCAL_ANSWER_API_TOKEN  # Copy privately into the second PowerShell window.
npx.cmd ts-node src/server.ts
```

In a second PowerShell window:

```powershell
$answerToken = Read-Host 'Paste the local answer API token'
$headers = @{ Authorization = "Bearer $answerToken" }
$emailId = '37af6317-77bb-43f2-a6ce-74a52fb4bad5'
$base = "http://127.0.0.1:3000/api/emails/$emailId"
$body = @{ question = 'What was the total managed expenditure?' } | ConvertTo-Json
$answer = Invoke-RestMethod -Method Post -Uri "$base/ask" -Headers $headers -ContentType 'application/json' -Body $body
$answer | ConvertTo-Json -Depth 12
Invoke-RestMethod -Uri "$base/answers?limit=10&offset=0" -Headers $headers | ConvertTo-Json -Depth 12
Invoke-RestMethod -Uri "$base/answers/$($answer.answerId)" -Headers $headers | ConvertTo-Json -Depth 12
```

`ANSWER_REQUEST_TIMEOUT_MS` and `ANSWER_CONCURRENCY` default to 150000 milliseconds and one active request. `OLLAMA_TIMEOUT_MS` controls the existing client transport timeout. The answer context defaults to 8192 and the output budget to 1024.

## Response contract

| Route | Successful response | Failure cases |
| --- | --- | --- |
| `POST /api/emails/:emailId/ask` | `AnswerResponse`, including deterministic insufficiency and partial results | 400 invalid input, 401 invalid local credentials, 404 unavailable route/document, 429 busy, 503 unavailable model, 504 timeout, 500 other technical failure |
| `GET /api/emails/:emailId/answers` | `{ answers, nextOffset }` with `createdAt` per answer | 400 invalid pagination, 401/404 access or scope, 504 read timeout |
| `GET /api/emails/:emailId/answers/:answerId` | The persisted `AnswerResponse` | 400 invalid IDs, 401/404 access or scope, 504 read timeout |

`AnswerResponse` returns the answer text, accepted claims, citations, missing evidence, warnings, status, calculation eligibility and timings. Status is `SUPPORTED`, `REVIEW_REQUIRED`, `PARTIAL`, `INSUFFICIENT_EVIDENCE` or `FAILED`. Technical responses can carry `failureCode`. Existing answer history uses the current document and attachment scope and is ordered newest first.

Citations expose physical PDF pages, attachment and document identifiers, SourceUnit IDs, source excerpts, review flags, and stored bounding boxes with their original coordinate origin. Numeric offsets are half-open JavaScript string offsets in the indicated raw SourceUnit or visual chunk. Direct email citations identify a persisted thread segment and have `chunkId: null`. Render excerpts and answers as text.

The existing `AnswerRun` JSON column stores a versioned, checksummed envelope. Its lookup identity includes the exact question hash, document and evidence revision, selected context, model digest, prompt version and verification policy. Failed runs and bypass diagnostics use separate identities. The live CLI/API commands above are required to validate PostgreSQL and Ollama behavior on this installation.

## Worker handoff for committed artifacts

After clean ingestion or storage, the worker runs the existing embedding auditor in verify-only mode when the active document and chunks already exist. It changes the same processing job to `READY` only after the active chunk and embedding manifests and full embedding coverage are verified. Missing artifacts leave the ingestion status in place. Questions are submitted through the existing `ask` endpoint.

Use the readiness diagnostic for previously processed emails. It reads by default. The optional flag performs the same guarded status transition as the worker.

```powershell
npx.cmd ts-node src/scripts/test-answer-readiness.ts $emailId
npx.cmd ts-node src/scripts/test-answer-readiness.ts $emailId --mark-ready
```
