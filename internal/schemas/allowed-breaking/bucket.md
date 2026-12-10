# Allowed breaking changes — internal/schemas/bucket.yml

One line per accepted finding: the endpoint plus the finding's description,
backticks included (format details in `../README.md`). Remove entries after
the PR merges — a stale entry masks future accidental breaks.

A break here means already-stored bucket objects stop parsing or readers lose
required fields — allowlist one only with a migration or upgrade seam in place
(see development_docs/migrations.md).

Pre-release pass over the unreleased session startup status (#718): the stored startup `phase`
and `observed` values become open strings so records written by a newer replica during a rolling
deploy still parse; readers normalize to the known phases. Widening, not narrowing: every stored
value remains valid. Remove after merge.

```text
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `allocating` of the request property `startup/observed/items/`
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `allocating` of the request property `startup/phase`
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `allocating` of the request property `startup_completion/startup/observed/items/`
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `allocating` of the request property `startup_completion/startup/phase`
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `starting` of the request property `startup/observed/items/`
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `starting` of the request property `startup/phase`
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `starting` of the request property `startup_completion/startup/observed/items/`
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `starting` of the request property `startup_completion/startup/phase`
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `workspace` of the request property `startup/observed/items/`
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `workspace` of the request property `startup/phase`
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `workspace` of the request property `startup_completion/startup/observed/items/`
PUT /_system/sessions/{pid}/{sid}.json removed the enum value `workspace` of the request property `startup_completion/startup/phase`
PUT /_system/sessions/{pid}/{sid}.json the `startup/observed/items/` request property's minLength was increased from `0` to `1`
PUT /_system/sessions/{pid}/{sid}.json the `startup/phase` request property's minLength was increased from `0` to `1`
PUT /_system/sessions/{pid}/{sid}.json the `startup_completion/startup/observed/items/` request property's minLength was increased from `0` to `1`
PUT /_system/sessions/{pid}/{sid}.json the `startup_completion/startup/phase` request property's minLength was increased from `0` to `1`
```

MO-8947 adds an optional `cleanup_id` to both existing host retry record variants.
oasdiff reports both variants as replaced. Existing claims and receipts still parse,
and the backfill indexes receipts that lack the field. Remove after merge.

```text
PUT /_system/host-retries/{digest}.json removed `subschema #1, subschema #2` from the request body `anyOf` list
```

In #842, local publication versions gain optional `content_updated_at` and Git sources
gain optional `prune_cutoff`. Both source variants retain their discriminators and required
fields. oasdiff reports the variants as replaced in the source head and its copy in a move
record. Remove after merge.

```text
GET /_system/notebook-moves/{nid}.json added `subschema #1, subschema #2` to the `source_record` response property `oneOf` list for the response status `200`
PUT /_system/notebook-moves/{nid}.json removed `subschema #1, subschema #2` from the `source_record` request property `oneOf` list
GET /projects/{pid}/notebooks/{nid}/source.json added `subschema #1, subschema #2` to the response body `oneOf` list for the response status `200`
PUT /projects/{pid}/notebooks/{nid}/source.json removed `subschema #1, subschema #2` from the request body `oneOf` list
```
