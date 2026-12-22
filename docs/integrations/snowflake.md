---
description: Browse Snowflake metadata with OAuth and load a table in Python using a password, key pair or OAuth token.
---

# Connect Snowflake to marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Snowflake**.

Use an account identifier such as `myorg-account1` or `myorg-account1.privatelink`.
Private addresses require `MARIMOHUB_INTEGRATIONS_PROBE=private`. Snowflake
uppercases unquoted role and database names. Use double quotes to preserve case,
for example `"Sales Reader"`. The [role header](https://docs.snowflake.com/en/developer-guide/snowflake-rest-api/setting-context)
accepts printable ASCII.

**Test connection** and **Browse** require OAuth. Both use metadata requests
without submitting SQL or starting a warehouse.

- **Test connection** checks the account, then the role and exact database name
  if configured. Each check counts toward the limit of 10 requests per minute.
- **Data** and MCP list [databases](https://docs.snowflake.com/en/developer-guide/snowflake-rest-api/reference/database),
  schemas, [tables and columns](https://docs.snowflake.com/en/developer-guide/snowflake-rest-api/reference/table)
  visible to the selected role or the token's default role. The default database
  does not restrict browsing. Row previews and the hub SQL editor are unavailable.

**Running a notebook query can resume a warehouse and [consume credits](https://docs.snowflake.com/en/user-guide/cost-understanding-compute).**
Select a table and choose **Open in Notebook** or **Copy Snippet**. The code
defines `load_table()` without connecting. Install `snowflake-connector-python`
and uncomment `rows = load_table()` to fetch up to 100 rows. The row limit does
not cap costs.

The notebook starter supports OAuth, passwords, and PKCS#8 key pairs. Verify the
user, schema, and warehouse access in a notebook. The sandbox provides
`MARIMOHUB_SNOWFLAKE_<NAME>_ACCOUNT/_USER/_WAREHOUSE/_DATABASE/_SCHEMA/_ROLE`
and `$MARIMOHUB_INTEGRATIONS_DIR/snowflake/<name>.json`. Password connections
also provide `_URL` for `snowflake-sqlalchemy`. For key pairs, `_PRIVATE_KEY_PATH`
points to the key file beside the descriptor.

See [how to use a connection in a notebook](../integrations.md#using-an-integration-in-a-notebook).

## Configuration reference

<!--@include: ../partials/integrations/snowflake.md-->
