# Email to Answer server configuration

The Express API and pg-boss worker use the same workspace profile, PostgreSQL database, and storage configuration. Run server commands from `server` so `.env` and existing-profile artifact paths resolve consistently.

## What to install

| Install | Used for | Setup |
| --- | --- | --- |
| Node.js 24 with npm | API and worker | Select version 24 in the Windows installer download. Run `npm.cmd ci` from `server` to install the locked project packages. [Node.js downloads](https://nodejs.org/en/download) |
| PostgreSQL and `psql.exe` | Application database and job queue | Use PostgreSQL 17 with its command-line tools for the native E2E setup. An existing workspace can use its provisioned PostgreSQL instance. [PostgreSQL Windows installer](https://www.postgresql.org/download/windows/) |
| pgvector | Embedding storage and similarity search | Install the extension on the PostgreSQL server and enable `vector` in the application database. If building from source on Windows, install Git and Visual Studio C++ build tools and target the installed PostgreSQL version. The E2E initializer enables `vector` after the extension files are installed. [pgvector Windows instructions](https://github.com/pgvector/pgvector#windows) |
| ClamAV | Email and attachment scanning | Install the Windows package with `clamscan.exe` and `freshclam.exe`. Configure FreshClam to download and update signatures, then use that signature folder as `CLAMAV_DATABASE_DIR`. [ClamAV downloads](https://www.clamav.net/downloads) · [Signature setup](https://docs.clamav.net/manual/Usage/SignatureManagement.html) |
| Docling Serve with RapidOCR | PDF extraction, OCR, and tables | For a native installation, install Python 3.12 and the `docling-serve[rapidocr]` package. Start the service on `127.0.0.1:5001`. [Python Windows downloads](https://www.python.org/downloads/windows/) · [Docling Serve package](https://pypi.org/project/docling-serve/) |
| Ollama | Local embeddings and answer generation | Install Ollama for Windows and pull the configured models. The default endpoint is `http://127.0.0.1:11434`. [Ollama Windows download](https://ollama.com/download/windows) |
| AWS CLI v2 | Isolated E2E S3 profile setup and verification | Install for the E2E guide's `aws.exe` commands or if your existing AWS credential workflow uses it. [AWS CLI Windows installation](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) |

For a new native Docling setup, create the virtual environment and install the package in a folder dedicated to Docling.

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install 'docling-serve[rapidocr]'
```

### Start or restart Docling on Windows

Stop the running Docling process with Ctrl+C in its terminal. In the PowerShell session that will launch Docling, set `USE_HUB_KERNELS=0` before starting it from the existing virtual environment. This disables Hugging Face Hub kernels and lets Granite Vision use standard PyTorch operations on the configured CUDA device. On the affected Windows setup, the Hub's Liger RMSNorm kernel failed to initialize because Triton was unavailable. [Hugging Face kernel settings](https://huggingface.co/docs/transformers/en/kernel_doc/loading_kernels#disable-kernels-globally) · [Docling Serve startup options](https://github.com/docling-project/docling-serve/blob/main/docs/configuration.md#webserver-configuration)

```powershell
$env:USE_HUB_KERNELS = '0'
.\.venv\Scripts\docling-serve.exe run --host 127.0.0.1 --port 5001
```

From another terminal, `Invoke-RestMethod 'http://127.0.0.1:5001/health'` checks service availability without starting a conversion. Use the targeted retry after the restart if the Docling logs identified the missing Triton dependency on specific pages. [Granite Vision retry instructions](docs/automated-pipeline.md#retry-a-granite-vision-initialization-failure)

### Install the default Ollama models

With Ollama running, pull and verify the default models. [Nomic Embed Text v1.5](https://ollama.com/library/nomic-embed-text:v1.5) · [Qwen3 4B](https://ollama.com/library/qwen3:4b)

```powershell
ollama pull nomic-embed-text:v1.5
ollama pull qwen3:4b
ollama list
```

The application also needs a database with the current schema and a private, versioned S3 bucket. The database role needs access to the application tables and permission to initialize and manage the `pgboss` queue schema. The API and worker load the S3 target at startup. Full ingestion needs S3 write access under the configured prefix, and stored originals and PDF citations can require version-specific reads. [Existing workspace configuration](#existing-workspace) · [E2E provisioning](docs/e2e-workspace.md)

## Existing workspace

Create `server/.env` if it does not already exist. Replace the placeholders with your provisioned database, local paths, and private S3 target. Use an absolute quarantine path writable by both processes. Use your configured AWS credential source for the existing profile.

```dotenv
DATABASE_URL=postgresql://APP_USER:URL_ENCODED_PASSWORD@127.0.0.1:5432/APP_DATABASE
QUARANTINE_DIR=C:/path/to/email-quarantine
CLAMAV_PATH=C:/path/to/clamav/clamscan.exe
CLAMAV_DATABASE_DIR=C:/path/to/clamav/signatures
AWS_REGION=YOUR_BUCKET_REGION
AWS_S3_BUCKET=YOUR_PRIVATE_VERSIONED_BUCKET
```

Keep `server/.env` private. Set `EMAIL_WORKSPACE_PROFILE=existing` in each PowerShell session launching the API, worker, or frontend. The existing workspace uses `server/.data` for processing artifacts and `originals/` for S3 objects.

Point `DATABASE_URL` at a provisioned application database. The current runtime schema adds `ChunkEmbedding`, `AnswerRun`, and additional `FinancialCell` columns after the checked-in Prisma migrations. Use the isolated E2E initializer below for the repository's fresh-database workflow. On an existing database, use `npx.cmd prisma migrate status` to check migration status and `npx.cmd ts-node src/scripts/test-answer-readiness.ts <email-id>` to verify a processed email.

## Start the API and worker

For browser use, the frontend launcher starts the API automatically. [Client setup](../client/README.md)

For standalone API calls, run the following from `server`. The API listens on `127.0.0.1:3000` by default. Send `Authorization: Bearer <token>` on direct requests to `/api/emails`. The protected routes require a token of at least 32 characters and a loopback connection. Use `NODE_ENV=development` for local API access.

```powershell
$env:EMAIL_WORKSPACE_PROFILE = 'existing'
$env:NODE_ENV = 'development'
$env:LOCAL_ANSWER_API_TOKEN = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
npm.cmd run dev
```

In a separate PowerShell window, run the worker from `server`. Set `ALLOW_S3_UPLOAD` to `true` for full ingestion when writes to the configured bucket are authorized.

```powershell
$env:EMAIL_WORKSPACE_PROFILE = 'existing'
$env:ALLOW_S3_UPLOAD = 'true'
npm.cmd run worker
```

When S3 uploads are disabled, a clean upload can stop at `SCANNED_CLEAN`. [Pipeline startup and smoke tests](docs/automated-pipeline.md)

## Runtime options

Put shared values in `server/.env` or set process-specific overrides in the corresponding PowerShell session.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Standalone API port. The frontend launcher chooses its own API port. |
| `MAX_UPLOAD_SIZE_MB` | `100` | Upload size limit in MB. ClamAV has a separate 100 MB per-file scanning limit. |
| `ALLOW_S3_UPLOAD` | Disabled | Set to `true` in the worker to promote scanned originals to S3 and continue processing. |
| `PIPELINE_VISUAL_EXTRACTION`, `PIPELINE_PAGE_RECOVERY` | Disabled | Set either to `true` in the worker to enable that optional phase. |
| `CLAMAV_SCAN_TIMEOUT_MS` | `300000` | Scan timeout in milliseconds. |
| `DOCLING_URL` | `http://127.0.0.1:5001` | The application accepts this endpoint only. |
| `DOCLING_OCR_PRESET`, `DOCLING_TABLE_PRESET`, `DOCLING_CHART_PRESET` | `rapidocr`, `tableformer_v1_accurate`, `granite_vision_v3_3` | Extraction presets. |
| `DOCLING_BATCH_SIZE`, `DOCLING_TIMEOUT_MS`, `DOCLING_VISUAL_TIMEOUT_MS`, `DOCLING_VISUAL_REVISION` | `5`, `660000`, `1860000`, `visual-v1` | Page batch size, request timeouts in milliseconds, and visual extraction revision. |
| `PDF_RENDER_DPI`, `PDF_RENDER_MAX_PIXELS` | `300`, `25000000` | Render resolution and per-page pixel cap. DPI accepts integers from 72 to 600. |
| `AI_PROVIDER`, `OLLAMA_BASE_URL` | `ollama`, `http://127.0.0.1:11434` | Ollama is the supported provider. Its endpoint must be an HTTP loopback origin. |
| `OLLAMA_EMBEDDING_MODEL`, `OLLAMA_ANSWER_MODEL` | `nomic-embed-text:v1.5`, `qwen3:4b` | Locally installed model tags. Use the same embedding model for indexing and retrieval. |
| `EMBEDDING_DIMENSIONS`, `OLLAMA_EMBED_BATCH_SIZE` | `768`, `16` | Fixed vector width and embedding batch size from 1 to 32. |
| `OLLAMA_TIMEOUT_MS`, `OLLAMA_NUM_CTX`, `OLLAMA_ANSWER_TOKENS` | `120000`, `8192`, `1024` | Ollama request timeout, context size, and answer token limit. |
| `ANSWER_REQUEST_TIMEOUT_MS`, `ANSWER_CONCURRENCY` | `150000`, `1` | API answer timeout in milliseconds and concurrent answer requests per process. |

## Isolated E2E workspace

Set `EMAIL_WORKSPACE_PROFILE=e2e` in both the frontend and worker sessions. The initializer provisions `email_intelligence_e2e` on native PostgreSQL 17, including pgvector and the runtime schema. The E2E profile uses `server/.e2e` for generated configuration, quarantine, and artifacts. Its S3 target comes from `server/.e2e/s3.json`, uses the `email-to-answer-e2e` AWS profile, and stores objects under `e2e-assessment/originals/`. ClamAV, Docling, and Ollama can use the same local service settings. [E2E database, S3, and startup instructions](docs/e2e-workspace.md)
