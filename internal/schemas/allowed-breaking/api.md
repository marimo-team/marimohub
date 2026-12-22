# Allowed breaking changes — packages/api/openapi.yaml

One line per accepted finding: the endpoint plus the finding's description,
backticks included (format details in `../README.md`). Remove entries after
the PR merges — a stale entry masks future accidental breaks.

Project integration creation accepts setup handoffs. Inventory returns totals without kind facets.

- GET /api/v1/integrations/inventory removed the required property `data/facets` from the response with the `200` status
- POST /api/v1/projects/{pid}/integration-setup/{request_id}/save api path removed without deprecation

Conversation clients now replace context collections with a version check.
Tool consent and skill reviews share one typed permission endpoint.

- PATCH /api/v1/projects/{pid}/conversations/{cid} added the new required request property `context`
- PATCH /api/v1/projects/{pid}/conversations/{cid} removed `subschema #1, subschema #2, subschema #3, subschema #4` from the request body `anyOf` list
- PATCH /api/v1/projects/{pid}/conversations/{cid} the request's body `type` changed from `any` to `object`
- POST /api/v1/projects/{pid}/conversations/{cid}/permissions/{rid}/skill-review api path removed without deprecation
- POST /api/v1/projects/{pid}/conversations/{cid}/permissions/{rid} the request body was restructured into a oneOf, so a payload that was previously valid may no longer be accepted

Table discovery uses repeated namespace parts, partial coverage and one preview endpoint for rows and statistics.

- GET /api/v1/projects/{pid}/integrations/{iid}/browse/namespaces for the `query` request parameter `parent`, the minItems was increased from `0` to `1`
- GET /api/v1/projects/{pid}/integrations/{iid}/browse/notebooks for the `query` request parameter `namespace`, the minItems was increased from `0` to `1`
- POST /api/v1/projects/{pid}/integrations/{iid}/browse/preview the `data` response's property `type` changed from `object` to `any` for status `200`
- POST /api/v1/projects/{pid}/integrations/{iid}/browse/preview removed the required property `data/columns` from the response with the `200` status
- POST /api/v1/projects/{pid}/integrations/{iid}/browse/preview removed the required property `data/rows` from the response with the `200` status
- POST /api/v1/projects/{pid}/integrations/{iid}/browse/profile api path removed without deprecation
- GET /api/v1/projects/{pid}/integrations/{iid}/browse/query/schema for the `query` request parameter `focus_namespace`, the minItems was increased from `0` to `1`
- GET /api/v1/projects/{pid}/integrations/{iid}/browse/schema for the `query` request parameter `namespace`, the minItems was increased from `0` to `1`
- GET /api/v1/projects/{pid}/integrations/{iid}/browse/tables for the `query` request parameter `namespace`, the minItems was increased from `0` to `1`
- GET /api/v1/projects/{pid}/integrations/{iid}/browse/tables/search for the `query` request parameter `namespace`, the minItems was increased from `0` to `1`
- GET /api/v1/projects/{pid}/integrations/{iid}/browse/tables/search removed the required property `data/browse_calls` from the response with the `200` status
- GET /api/v1/projects/{pid}/integrations/{iid}/browse/tables/search removed the required property `data/coverage/complete` from the response with the `200` status
- GET /api/v1/projects/{pid}/integrations/{iid}/browse/tables/search removed the required property `data/scanned_entries` from the response with the `200` status
