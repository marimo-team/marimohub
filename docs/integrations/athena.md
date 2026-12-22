---
description: Set up a workgroup, AWS credentials and an S3 location for Athena results, then connect with PyAthena in a notebook.
---

# Query Amazon S3 with Amazon Athena

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Amazon Athena**.

Set the AWS region and the S3 staging directory for query results. Choose
the database, catalog and workgroup that your notebook should use.

The sandbox gets `MARIMOHUB_ATHENA_<NAME>_URL` for PyAthena's SQLAlchemy
dialect, plus `_REGION/_DATABASE/_WORKGROUP/_CATALOG/_S3_STAGING_DIR` and a
descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/athena/<name>.json`. Athena writes
query results to the staging prefix, so the credentials need write access to it.

With ambient credentials the URL keeps PyAthena's empty userinfo (`://:@`),
which is what makes the driver fall through to boto3's provider chain — an
instance profile, or an [S3 integration](./s3.md) that claims the ambient AWS
variables.

See [notebook connection settings](../integrations.md#using-an-integration-in-a-notebook) for package installation and environment variables.

## Configuration reference

<!--@include: ../partials/integrations/athena.md-->
