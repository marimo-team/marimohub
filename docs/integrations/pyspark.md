---
description: Set up a remote Spark Connect session for marimo notebooks and choose how each user signs in.
---

# Use PySpark with Spark Connect

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **PySpark (Spark Connect)**.

For per-user access, follow [personal sign-in for Spark Connect](./iceberg-rest.md#personal-sign-in-for-iceberg-rest-and-spark-connect).

With token authentication or no authentication, pass `MARIMOHUB_PYSPARK_<NAME>_REMOTE`
to `SparkSession.builder.remote()`. Apply the settings from `pyspark/<name>.json`
before calling `getOrCreate()`. Token authentication also sets the named `_TOKEN`
variable. The integration supports a user ID, gRPC keepalive and metadata, and
plain or encrypted Spark settings. Provision the Spark cluster separately.

By default, `ambient_env` also exports `SPARK_REMOTE` for
[marimo discovery](../integrations.md#vendor-standard-variables-and-one-click-connections) and
`SparkSession.builder.getOrCreate()`.

**Test** verifies DNS, TCP reachability, and the TLS handshake when enabled. It
does not create a Spark session or validate authentication and Spark configuration.

See [notebook connection settings](../integrations.md#using-an-integration-in-a-notebook) for package installation and environment variables.

## Configuration reference

<!--@include: ../partials/integrations/pyspark.md-->
