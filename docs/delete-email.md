# Delete one email from the existing workspace

Keep the original EML outside the application's quarantine before deleting the workspace copy. Stop the existing API/frontend and the document worker with Ctrl+C before confirmed deletion. This also stops older running processes that cannot take the maintenance lock. Finish any manual pipeline or recovery scripts first.

## Inventory the assessment email

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
$env:EMAIL_WORKSPACE_PROFILE = 'existing'
$emailId = '37af6317-77bb-43f2-a6ce-74a52fb4bad5'
npx.cmd ts-node src/scripts/delete-email.ts $emailId --dry-run
```

Review the subject, database table counts, pg-boss jobs, local artifacts, shared files, and recorded S3 versions. The dry run reads the database and local files. The confirmed run checks the scope again before it deletes.

## Delete the target

```powershell
npx.cmd ts-node src/scripts/delete-email.ts $emailId --confirm
```

The script verifies the original `Email-Intelligence` database name. It deletes the target's database records and matching jobs in one transaction and checks the removed counts. An active target job blocks deletion. Let its worker finish or shut down gracefully, then take another dry run.

Local cleanup runs after commit. The report distinguishes database success from local or S3 cleanup failures. In case of failure, keep the report and resolve the named artifacts before re-uploading. Current quarantine files, email-scoped manifests, and recovery artifacts with verifiable ownership are in scope. Standalone diagnostics without ownership metadata or at custom paths need separate review.

## Optional S3 deletion

Choose this version of the confirmed command during the deletion run if you are authorized to permanently remove the recorded S3 object versions.

```powershell
npx.cmd ts-node src/scripts/delete-email.ts $emailId --confirm --delete-s3
```

The script preserves keys referenced by other stored-file records. For eligible keys it verifies the recorded bucket, key, version, size and checksum and requests deletion of that exact version. Confirm that no external consumer needs the object before using this option. [AWS S3 version deletion](https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteObject.html)

## Restart and re-upload

Start the worker from the server directory.

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\server'
$env:EMAIL_WORKSPACE_PROFILE = 'existing'
npm.cmd run worker
```

Start the existing workspace in a second terminal.

```powershell
Set-Location 'C:\Users\kpada\OneDrive\Documents\email-to-answer\client'
$env:EMAIL_WORKSPACE_PROFILE = 'existing'
npm.cmd run dev -- --port 5173 --strictPort --open
```

Upload the original EML at `http://127.0.0.1:5173`. Confirm the upload opens a new email ID and that committed progress starts again. The storage stage can reuse a retained content-addressed S3 object after scanning and verifying it.
