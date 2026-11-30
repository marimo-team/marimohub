# Configuration schemas

These committed snapshots contain vendor schemas, not user configuration. The editor loads them locally with its lazy-loaded code. It never fetches schema URLs from user documents.

The JSON editor uses these schemas for property and value suggestions. Model names have no catalog suggestions. Examples are maintained in `../configurationSchemas.ts` and checked against these snapshots.

Syntax and object-shape errors block saving and connection tests. Schema mismatches, including unknown fields, produce warnings without changing the configuration.

Sources:

| File                   | Source                                                                          |
| ---------------------- | ------------------------------------------------------------------------------- |
| `opencode.json`        | [OpenCode](https://opencode.ai/config.json), JSON Schema 2020-12                |
| `claude-settings.json` | [Claude Code](https://json.schemastore.org/claude-code-settings.json), draft-07 |

Refresh and compact all snapshots from the repository root:

```sh
pnpm --filter @marimo-hub/web schemas:refresh
```

The command removes unused descriptions, examples, titles, and defaults. Model catalog references become strings, so new or custom model IDs need no catalog update. Other validation rules, property names, and references are preserved. All downloads and schema checks must succeed before it replaces any snapshot.

Review the diff and run the tests before committing:

```sh
pnpm --filter @marimo-hub/web exec vp test scripts/refresh-config-schemas.test.mjs src/components/form/schema-form
```
