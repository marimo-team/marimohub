# Workspace transfer benchmark

Run from the checkout root with the repository's Node and pnpm versions, Python 3.9+,
OpenSSL and a local Docker daemon. Allow several GiB of free disk. These commands run the
TypeScript sources without a build, deployment or application credentials.

```sh
pnpm install --frozen-lockfile
apps/server/node_modules/.bin/tsx scripts/workspace-transfer/run.ts smoke
apps/server/node_modules/.bin/tsx scripts/workspace-transfer/run.ts full > results.jsonl
```

- `smoke` runs four files just over the 8 MiB streaming threshold with direct transfers
  enabled, then disabled. It exercises incremental capture in both modes.
- `full` runs `large` (4 × 225 MiB, both modes) and `many` (13,500 × 4 KiB, direct
  enabled). Run either separately. Use `--direct` or `--controller` to select one mode.
  Small files use bounded batches in either mode.

To exercise the missing checksum fallback, run
`apps/server/node_modules/.bin/tsx scripts/workspace-transfer/run.ts large --direct --rustfs`.
RustFS 1.0.1 omits SHA-256 in `ListParts`. Expect a signed PUT, an abort, a controller
reread with verified SDK parts and a signed GET per file. MinIO supports the direct
path without the reread.

Each sample creates a fresh TLS container bound to loopback, an empty bucket and a
local sandbox. Files use SHAKE-256 blocks of up to 1 MiB seeded by `42/index/byteOffset`.
The harness calls required workspace capture, destroys the sandbox and restores into an
empty one. A read-only Python process hashes the sorted filenames, sizes and SHA-256 file
digests. Incremental runs recapture unchanged files, then overwrite one without changing its
size, remove one, rename one and add one before another capture and fresh verification.
Soft deletion must hide the notebook while retaining metadata. Hard deletion must empty
its entire prefix. The harness checks for unfinished multipart uploads before removing
the remaining catalog data, bucket, container, certificate and local files, including on errors.

## Reading results

For comparisons with a revision that lacks the benchmark, copy only
`scripts/workspace-transfer/` and `packages/storage-s3/testing/fixture.ts` from the
same revision into a separate disposable checkout. Install that checkout’s locked
dependencies and use the same command there.

Each line is one sample. Check the exit code, `error`, `inventoryFailed`, `cleanup`,
`notebookObjects` and `inventory.multipartUploads`. `revision` is HEAD. Compare clean
revisions on the same machine with the same harness and matching manifest digests.
For example, save one run per revision and summarize the phases in milliseconds with jq.

```sh
jq -c '{revision,name,direct,manifest,error,cleanup,retries:.inventory.retries,
        ms:(.phases | map_values(.ms))}' before.jsonl after.jsonl
```

Stop and reopen measure workspace capture and restore only. Verification, tombstone
publication and full purge have separate clocks. `logicalMiBps` divides the entire fixture
size by elapsed time, including on incremental stops. Use `phases.*.ops` to distinguish
skips from transfers. SDK counts include metadata and retries. `inventory.peak` reports
peak simultaneous SDK requests, excluding signed traffic. `signedPut` and `signedGet`
count direct sandbox dispatches, while `controllerRead` and `controllerWrite` count
controller streams. The production pipeline allows two large files in parallel per workspace,
three capture batches with eight uploads each and up to 32 restore reads. Scenarios run
serially. This benchmark excludes scheduling, kernel startup, session coordination and API
latency.

## Optional disposable service

MinIO tests actual SDK signing, multipart checksums and signed Python HTTPS requests.
It cannot establish another provider's checksum, conditional write or signature behavior,
nor reproduce remote sandbox transport or networking. To test storage separately, append
`--live` to the smoke command. Use only a dedicated disposable **test** endpoint and
restricted test credentials. Supply `TRANSFER_ENDPOINT` (HTTPS origin), `TRANSFER_REGION`,
`TRANSFER_ACCESS_KEY_ID`, `TRANSFER_SECRET_ACCESS_KEY` and optionally
`TRANSFER_SESSION_TOKEN` through the environment. Never use shared or production accounts.

The service must support path-style S3 and allow creation and deletion of new unversioned
`transfer-test-<uuid>` buckets, object read/write/list/delete and multipart operations.
The runner never accepts an existing bucket. External requests and storage may cost money.
After a forced interruption or failed cleanup, inspect the disposable account for abandoned
test buckets and multipart uploads.
