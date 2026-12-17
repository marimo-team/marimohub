# Workspace transfer benchmark

Run from the repo root with Node, pnpm, Python 3.9+, OpenSSL, local Docker and several GiB
of free disk. The default uses a disposable MinIO container over loopback HTTPS.

```sh
pnpm install --frozen-lockfile
bench() { apps/server/node_modules/.bin/tsx scripts/workspace-transfer/run.ts "$@"; }
bench smoke
bench full > results.jsonl
bench large --direct --rustfs
bench large --direct --drop-put
```

| Scenario | Files                | Default modes                       |
| -------- | -------------------- | ----------------------------------- |
| `smoke`  | 4 × (8 MiB + 1 byte) | Direct, controller                  |
| `large`  | 4 × 225 MiB          | Direct, controller                  |
| `many`   | 13,500 × 4 KiB       | Direct enabled, small files batched |

`full` runs `large` then `many`. Select one mode with `--direct` or `--controller`.
Each sample generates SHAKE-256 blocks seeded by `42/index/byteOffset`. Each scenario
captures initial, unchanged and edited files. Initial and edited captures restore to
fresh local sandboxes and verify every filename, size and SHA-256. The edit includes a
same-size overwrite, rename, addition and deletion.

For local `smoke` or `large`, `--direct --drop-put` injects a lost response on every
signed PUT. The Python client receives a real HTTP 200, then raises `RemoteDisconnected`
before the upload helper sees a status. Each `droppedPut` must trigger one abort, one
`controllerRead` and a fresh multipart upload. This simulates a transport failure before
part verification, independently of missing checksums.

## Compare runs

Run the same harness on the same machine and compare manifest digests. For older revisions, copy
`scripts/workspace-transfer/` and `packages/storage-s3/testing/fixture.ts` into a separate
checkout and install its locked dependencies.

```sh
jq -c '{revision,provider,name,direct,dropPut,manifest,changedManifest,error,cleanup,retries:.inventory.retries,
        ms:(.phases | map_values(.ms))}' before.jsonl after.jsonl
```

- Each JSON line is one sample. Stop measures capture and reopen measures restore.
  Verification, soft deletion and full purge are timed separately.
- `logicalMiBps` counts the full fixture even for skipped files. Check `phases.*.ops` for
  actual transfers. MinIO uses `signedPut` and `signedGet` in direct mode. RustFS 1.0.1
  omits SHA-256 from `ListParts`, so expect an abort and `controllerRead` after each
  signed PUT. `inventory.peak` counts concurrent SDK requests only.
- Require exit zero, `cleanup: true`, zero `notebookObjects` and zero `inventory.multipartUploads`.
  Cleanup also runs on errors. Inspect disposable resources after an interrupted run.

## External storage

Local runs cannot establish another provider’s checksum, signature or conditional write
behavior. For a **disposable test service**, run `bench smoke --live` with
`TRANSFER_ENDPOINT` (HTTPS origin), `TRANSFER_REGION`, `TRANSFER_ACCESS_KEY_ID`,
`TRANSFER_SECRET_ACCESS_KEY` and optional `TRANSFER_SESSION_TOKEN` in the environment.
Use restricted test credentials. Never use shared or production accounts.

The service must support path-style S3, object and multipart operations, and creation
and deletion of unversioned `transfer-test-<uuid>` buckets. Existing buckets are never
accepted. External storage and requests may incur charges. Compute stays local.
