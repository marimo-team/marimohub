# Allowed breaking changes — packages/api/openapi.yaml

One line per accepted finding: the endpoint plus the finding's description,
backticks included (format details in `../README.md`). Remove entries after
the PR merges — a stale entry masks future accidental breaks.

For #975, both stream variants add only an optional `model` string. Send and
resume keep their existing required fields and discriminators. Remove after merge.

```text
POST /api/v1/projects/{pid}/conversations/{cid}/stream removed `subschema #1, subschema #2` from the request body `anyOf` list
```
