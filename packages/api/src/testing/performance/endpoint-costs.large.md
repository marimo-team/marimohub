# Endpoint storage costs: large

200 projects × 50 notebooks; 2,000 terminal + 5 live sessions.
Each call costs one simulated round trip of 25 ms. CPU, compute and network transfer time are excluded.
Rounds include the first I/O round. Calls/round lists parallel widths in order; 16×3 means three rounds of 16 calls.
Cold uses fresh services; warm repeats on the same services. Each scenario starts from an independent copy of the fixture.

<!-- prettier-ignore -->
| Endpoint/scenario | Cache | Work | Storage calls | Rounds | Est. ms @25ms | Operations | Calls/round |
| --- | --- | --- | ---: | ---: | ---: | --- | --- |
| GET /me | cold | response | 23 | 8 | 200 | get: 20, get304: 1, head: 2 | 1×7, 16 |
| GET /me | cold | deferred | 0 | 0 | 0 | — | — |
| GET /me | warm | response | 19 | 4 | 100 | get304: 18, head: 1 | 1×3, 16 |
| GET /me | warm | deferred | 0 | 0 | 0 | — | — |
| GET /me (erin: app-user in every project) | cold | response | 207 | 20 | 500 | get: 204, get304: 1, head: 2 | 1×7, 16×12, 8 |
| GET /me (erin: app-user in every project) | cold | deferred | 0 | 0 | 0 | — | — |
| GET /me (erin: app-user in every project) | warm | response | 203 | 16 | 400 | get304: 202, head: 1 | 1×3, 16×12, 8 |
| GET /me (erin: app-user in every project) | warm | deferred | 0 | 0 | 0 | — | — |
| GET /projects | cold | response | 206 | 19 | 475 | get: 204, get304: 1, head: 1 | 1×6, 16×12, 8 |
| GET /projects | cold | deferred | 0 | 0 | 0 | — | — |
| GET /projects | warm | response | 202 | 15 | 375 | get304: 202 | 1×2, 16×12, 8 |
| GET /projects | warm | deferred | 0 | 0 | 0 | — | — |
| GET /projects (owner of all) | cold | response | 6 | 6 | 150 | get: 4, get304: 1, head: 1 | 1×6 |
| GET /projects (owner of all) | cold | deferred | 0 | 0 | 0 | — | — |
| GET /projects (owner of all) | warm | response | 2 | 2 | 50 | get304: 2 | 1×2 |
| GET /projects (owner of all) | warm | deferred | 0 | 0 | 0 | — | — |
| GET /projects/{pid} | cold | response | 6 | 6 | 150 | get: 5, head: 1 | 1×6 |
| GET /projects/{pid} | cold | deferred | 0 | 0 | 0 | — | — |
| GET /projects/{pid} | warm | response | 2 | 2 | 50 | get: 1, get304: 1 | 1×2 |
| GET /projects/{pid} | warm | deferred | 0 | 0 | 0 | — | — |
| GET /projects/{pid}/notebooks | cold | response | 7 | 7 | 175 | get: 5, get304: 1, head: 1 | 1×7 |
| GET /projects/{pid}/notebooks | cold | deferred | 0 | 0 | 0 | — | — |
| GET /projects/{pid}/notebooks | warm | response | 3 | 3 | 75 | get: 1, get304: 2 | 1×3 |
| GET /projects/{pid}/notebooks | warm | deferred | 0 | 0 | 0 | — | — |
| GET /projects/{pid}/notebooks/{nid} | cold | response | 9 | 7 | 175 | get: 8, head: 1 | 1×6, 3 |
| GET /projects/{pid}/notebooks/{nid} | cold | deferred | 0 | 0 | 0 | — | — |
| GET /projects/{pid}/notebooks/{nid} | warm | response | 5 | 3 | 75 | get: 4, get304: 1 | 1×2, 3 |
| GET /projects/{pid}/notebooks/{nid} | warm | deferred | 0 | 0 | 0 | — | — |
| GET …/notebooks/{nid}/content | cold | response | 10 | 8 | 200 | get: 9, head: 1 | 1×6, 3, 1 |
| GET …/notebooks/{nid}/content | cold | deferred | 0 | 0 | 0 | — | — |
| GET …/notebooks/{nid}/content | warm | response | 6 | 4 | 100 | get: 5, get304: 1 | 1×2, 3, 1 |
| GET …/notebooks/{nid}/content | warm | deferred | 0 | 0 | 0 | — | — |
| GET /apps?project_id=&limit=20 | cold | response | 28 | 9 | 225 | get: 26, get304: 1, head: 1 | 1×7, 16, 5 |
| GET /apps?project_id=&limit=20 | cold | deferred | 0 | 0 | 0 | — | — |
| GET /apps?project_id=&limit=20 | warm | response | 24 | 5 | 125 | get: 1, get304: 23 | 1×3, 16, 5 |
| GET /apps?project_id=&limit=20 | warm | deferred | 0 | 0 | 0 | — | — |
| GET /apps?limit=20 (unscoped) | cold | response | 228 | 22 | 550 | get: 225, get304: 2, head: 1 | 1×6, 16×12, 8, 1, 16, 5 |
| GET /apps?limit=20 (unscoped) | cold | deferred | 0 | 0 | 0 | — | — |
| GET /apps?limit=20 (unscoped) | warm | response | 224 | 18 | 450 | get304: 224 | 1×2, 16×12, 8, 1, 16, 5 |
| GET /apps?limit=20 (unscoped) | warm | deferred | 0 | 0 | 0 | — | — |
| GET /projects/{pid}/sessions | cold | response | 213 | 21 | 525 | get: 211, head: 1, list: 1 | 1×7, 16×12, 11, 3 |
| GET /projects/{pid}/sessions | cold | deferred | 0 | 0 | 0 | — | — |
| GET /projects/{pid}/sessions | warm | response | 6 | 4 | 100 | get: 4, get304: 1, list: 1 | 1×3, 3 |
| GET /projects/{pid}/sessions | warm | deferred | 0 | 0 | 0 | — | — |
| GET /projects/{pid}/thumbnails | cold | response | 57 | 9 | 225 | get: 55, get304: 1, head: 1 | 1×7, 32, 18 |
| GET /projects/{pid}/thumbnails | cold | deferred | 0 | 0 | 0 | — | — |
| GET /projects/{pid}/thumbnails | warm | response | 53 | 5 | 125 | get: 51, get304: 2 | 1×3, 32, 18 |
| GET /projects/{pid}/thumbnails | warm | deferred | 0 | 0 | 0 | — | — |
| GET …/notebooks/{nid}/thumbnail | cold | response | 8 | 8 | 200 | get: 7, head: 1 | 1×8 |
| GET …/notebooks/{nid}/thumbnail | cold | deferred | 0 | 0 | 0 | — | — |
| GET …/notebooks/{nid}/thumbnail | warm | response | 4 | 4 | 100 | get: 2, get304: 2 | 1×4 |
| GET …/notebooks/{nid}/thumbnail | warm | deferred | 0 | 0 | 0 | — | — |
| GET /search?q=revenue | cold | response | 138 | 43 | 1075 | get: 84, get304: 33, head: 21 | 1×6, 8×5, 2×9, 8, 4, 2, 8, 4, 2, 4, 2×2, 4, 2×2, 4, 2×2, 4, 2×2, 4, 2×2, 4, 2 |
| GET /search?q=revenue | cold | deferred | 0 | 0 | 0 | — | — |
| GET /search?q=revenue | warm | response | 134 | 39 | 975 | get: 40, get304: 74, head: 20 | 1×2, 8×5, 2×9, 8, 4, 2, 8, 4, 2, 4, 2×2, 4, 2×2, 4, 2×2, 4, 2×2, 4, 2×2, 4, 2 |
| GET /search?q=revenue | warm | deferred | 0 | 0 | 0 | — | — |
| GET /search?q=revenue&project_id= | cold | response | 68 | 14 | 350 | get: 45, get304: 2, head: 21 | 1×8, 16, 8, 16, 8×2, 4 |
| GET /search?q=revenue&project_id= | cold | deferred | 0 | 0 | 0 | — | — |
| GET /search?q=revenue&project_id= | warm | response | 64 | 10 | 250 | get: 40, get304: 4, head: 20 | 1×4, 16, 8, 16, 8×2, 4 |
| GET /search?q=revenue&project_id= | warm | deferred | 0 | 0 | 0 | — | — |
| POST …/sessions (edit; cold=create, warm=reuse) | cold | response | 2446 | 176 | 4400 | get: 2025, get304: 404, head: 1, list: 7, put: 9 | 1×5, 4, 1×2, 16×12, 11, 2, 1×4, 17, 16×48, 13, 17, 16×61, 8, 6, 16×25, 3, 1×2, 3, 2×2, 1, 2, 1×2, 4 |
| POST …/sessions (edit; cold=create, warm=reuse) | cold | deferred | 0 | 0 | 0 | — | — |
| POST …/sessions (edit; cold=create, warm=reuse) | warm | response | 8 | 5 | 125 | get: 6, get304: 2 | 1, 4, 1×3 |
| POST …/sessions (edit; cold=create, warm=reuse) | warm | deferred | 0 | 0 | 0 | — | — |
| POST …/sessions (edit; new notebook each call) | cold | response | 2446 | 176 | 4400 | get: 2025, get304: 404, head: 1, list: 7, put: 9 | 1×5, 4, 1×2, 16×12, 11, 2, 1×4, 17, 16×48, 13, 17, 16×61, 8, 6, 16×25, 3, 1×2, 3, 2×2, 1, 2, 1×2, 4 |
| POST …/sessions (edit; new notebook each call) | cold | deferred | 0 | 0 | 0 | — | — |
| POST …/sessions (edit; new notebook each call) | warm | response | 32 | 19 | 475 | get: 16, get304: 3, list: 4, put: 9 | 1, 4, 1×3, 2, 1×5, 3×2, 2, 1, 2, 1×2, 4 |
| POST …/sessions (edit; new notebook each call) | warm | deferred | 0 | 0 | 0 | — | — |
| GET …/sessions/{sid} | cold | response | 8 | 8 | 200 | get: 7, head: 1 | 1×8 |
| GET …/sessions/{sid} | cold | deferred | 0 | 0 | 0 | — | — |
| GET …/sessions/{sid} | warm | response | 4 | 4 | 100 | get: 1, get304: 3 | 1×4 |
| GET …/sessions/{sid} | warm | deferred | 0 | 0 | 0 | — | — |
| POST …/sessions/{sid}/heartbeat (edit) | cold | response | 8 | 7 | 175 | get: 7, head: 1 | 1×5, 2, 1 |
| POST …/sessions/{sid}/heartbeat (edit) | cold | deferred | 0 | 0 | 0 | — | — |
| POST …/sessions/{sid}/heartbeat (edit) | warm | response | 4 | 3 | 75 | get: 1, get304: 3 | 1, 2, 1 |
| POST …/sessions/{sid}/heartbeat (edit) | warm | deferred | 0 | 0 | 0 | — | — |
| PATCH …/notebooks/{nid} {code} (no live editor) | cold | response | 237 | 43 | 1075 | get: 221, head: 1, list: 3, put: 12 | 1×9, 3, 1×2, 16×12, 11, 1×6, 3, 1×11 |
| PATCH …/notebooks/{nid} {code} (no live editor) | cold | deferred | 0 | 0 | 0 | — | — |
| PATCH …/notebooks/{nid} {code} (no live editor) | warm | response | 30 | 26 | 650 | get: 14, get304: 1, list: 3, put: 12 | 1×5, 3, 1×8, 3, 1×11 |
| PATCH …/notebooks/{nid} {code} (no live editor) | warm | deferred | 0 | 0 | 0 | — | — |
| periodic save: notebooks.commitSession (live editor) | cold | response | 25 | 18 | 450 | get: 12, head: 3, list: 2, put: 8 | 3, 1, 2, 3×2, 1×13 |
| periodic save: notebooks.commitSession (live editor) | cold | deferred | 0 | 0 | 0 | — | — |
| periodic save: notebooks.commitSession (live editor) | warm | response | 24 | 17 | 425 | get: 11, head: 3, list: 2, put: 8 | 3, 1, 2, 3×2, 1×12 |
| periodic save: notebooks.commitSession (live editor) | warm | deferred | 0 | 0 | 0 | — | — |
| POST …/sessions (app; cold=admit, warm=re-admit) | cold | response | 2442 | 180 | 4500 | get: 2024, get304: 402, head: 3, list: 8, put: 5 | 1×5, 4, 1×2, 16×12, 11, 1×3, 2, 1×3, 17, 16×48, 13, 17, 16×61, 8, 6, 16×25, 1×8, 2, 1, 2, 1×2 |
| POST …/sessions (app; cold=admit, warm=re-admit) | cold | deferred | 1 | 1 | 25 | put: 1 | 1 |
| POST …/sessions (app; cold=admit, warm=re-admit) | warm | response | 9 | 6 | 150 | get: 7, get304: 2 | 1, 4, 1×4 |
| POST …/sessions (app; cold=admit, warm=re-admit) | warm | deferred | 0 | 0 | 0 | — | — |
