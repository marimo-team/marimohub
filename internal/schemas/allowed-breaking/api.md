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
