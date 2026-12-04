# Production dependency audit

Run `pnpm audit:prod` before a release. CI blocks on scanner failures, incomplete reports,
and unapproved high or critical advisories in production dependencies.

Each [allowlist entry](../scripts/audit-production.mjs) names a GitHub Security Advisory and
explains why it does not affect the hub. Remove the entry when the dependency is patched.
