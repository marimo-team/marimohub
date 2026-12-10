# Allowed breaking changes — internal/schemas/integrations.yml

One line per accepted finding: the endpoint plus the finding's description,
backticks included (format details in `../README.md`). Remove entries after
the PR merges — a stale entry masks future accidental breaks.

A break here means stored integration configs stop validating, or a secret
path moved — the latter always needs a decrypt-and-reseal migration (bump the
kind's `schemaVersion` and add a `migrate` step).

Personal device sign-in adds an opt-in authentication method to two existing kinds.

- GET /kinds/iceberg_rest/config added `subschema #2` to the `auth` response property `oneOf` list for the response status `200`
- GET /kinds/pyspark/config added `subschema #2` to the `auth` response property `oneOf` list for the response status `200`
