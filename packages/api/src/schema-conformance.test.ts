/**
 * Schema-conformance guard.
 *
 * The domain shapes live ONCE, as the zod schemas in `@marimo-hub/core`. The
 * OpenAPI response schemas in `./shared` are NOT re-derived at runtime from the
 * core schemas, because the published OpenAPI document must stay byte-identical
 * and the API copies differ from core in deliberate, doc-affecting ways:
 *
 *   - `schema_version` is an internal persistence field, omitted from the public
 *     response shapes entirely (the detail responses project through `toPublic*`).
 *   - datetime fields use the `dt()` helper (a plain `z.string()` carrying an
 *     OpenAPI `format`/`example`) vs core's `z.iso.datetime()`.
 *   - id fields are plain `z.string()` (no `pattern`) vs core's branded
 *     regex+transform schemas.
 *   - the public response shapes omit internal fields (`key_prefix` on notebook
 *     entries; `user_id` / `runtime` / `sandbox_id` / `used_fallback` on
 *     sessions).
 *
 * Deriving the response schemas from core would therefore CHANGE the contract,
 * so instead this guard asserts the two stay in sync at the FIELD level. It
 * compares the actual zod `.shape` key sets (not value types — the narrowing
 * differences above are intentional). Adding a field to a core schema without
 * reflecting it in the API response schema (or vice versa) fails this test, so
 * the OpenAPI contract can no longer silently lie about the core shape.
 *
 * Why runtime (not purely type-level): the repo's `pnpm check` and `pnpm build`
 * do not run `tsc` over `*.test.ts` files, so a `type Expect<...>` assertion
 * here would never be evaluated. A `pnpm test` (vitest) runtime check on the
 * real schema shapes is what actually exercises the guard.
 */

import { describe, expect, it } from 'vitest';
import {
	NotebookMetaSchema as CoreNotebookMetaSchema,
	ProjectMemberSchema as CoreProjectMemberSchema,
	ProjectSchema as CoreProjectSchema,
	SessionSchema as CoreSessionSchema,
	SnapshotNotebookEntrySchema as CoreSnapshotNotebookEntrySchema,
	SnapshotProjectEntrySchema as CoreSnapshotProjectEntrySchema,
	VersionSchema as CoreVersionSchema,
	LocalSourceSchema as CoreLocalSourceSchema,
	GitSourceSchema as CoreGitSourceSchema,
} from '@marimo-hub/core';
import {
	NotebookMetaResponseSchema,
	ProjectMemberResponseSchema,
	ProjectResponseSchema,
	SessionResponseSchema,
	SnapshotNotebookEntrySchema,
	SnapshotProjectEntrySchema,
	SourceResponseSchema,
	NotebookVersionResponseSchema,
	LocalSourceResponseSchema,
	GitSourceResponseSchema,
} from './shared';

/** Sorted key set of a zod object schema (tolerates `.openapi()` wrapping). */
function shapeKeys(schema: unknown): string[] {
	const s = schema as {
		shape?: Record<string, unknown>;
		_def?: { shape?: Record<string, unknown> };
	};
	const shape = s.shape ?? s._def?.shape;
	if (!shape) throw new Error('expected a zod object schema with a .shape');
	return Object.keys(shape).sort();
}

describe('schema conformance: api response shapes vs core public shapes', () => {
	it('ProjectMember variants have the same field set as the core schema', () => {
		for (const variant of ProjectMemberResponseSchema.options) {
			expect(shapeKeys(variant)).toEqual(shapeKeys(CoreProjectMemberSchema));
		}
	});

	it.each([
		{ user_id: 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV', role: 'admin' },
		{ email: 'person@example.com', role: 'admin' },
		{ group: '/teams/data', role: 'viewer' },
		{ group: '/teams/data', role: 'editor' },
		{ group: '/teams/data', role: 'manager' },
		{ group: '/teams/data', role: 'app-user' },
	])('accepts supported member response %j', (member) => {
		expect(ProjectMemberResponseSchema.parse(member)).toEqual(member);
	});

	it.each([
		{ role: 'viewer' },
		{ group: '/teams/data', role: 'admin' },
		{ user_id: 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV', email: 'person@example.com', role: 'viewer' },
		{ user_id: 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV', group: '/teams/data', role: 'viewer' },
		{ email: 'person@example.com', group: '/teams/data', role: 'viewer' },
		{
			user_id: 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV',
			email: 'person@example.com',
			group: '/teams/data',
			role: 'viewer',
		},
	])('rejects unsupported member response %j', (member) => {
		expect(ProjectMemberResponseSchema.safeParse(member).success).toBe(false);
		expect(CoreProjectMemberSchema.safeParse(member).success).toBe(false);
	});

	const internalLocalSource = ['schema_version', 'publication', 'creation'];
	const internalGitSource = ['schema_version', 'prune_cutoff'];
	const storedResponses: [string, unknown, unknown, string[]][] = [
		['NotebookVersion', NotebookVersionResponseSchema, CoreVersionSchema, ['schema_version']],
		['LocalSource', LocalSourceResponseSchema, CoreLocalSourceSchema, internalLocalSource],
		['GitSource', GitSourceResponseSchema, CoreGitSourceSchema, internalGitSource],
	];
	it.each(storedResponses)('%s omits its storage fields', (_name, api, core, internal) => {
		const coreKeys = shapeKeys(core);
		expect(coreKeys).toEqual(expect.arrayContaining(internal));
		const expected = coreKeys.filter((key) => !internal.includes(key));
		// Projected from the current publication; the stored source has no second copy.
		if (core === CoreLocalSourceSchema) expected.push('versioned_paths');
		expect(expected.sort()).toEqual(shapeKeys(api));
	});

	it('NotebookMeta omits its internal storage and move fields', () => {
		const coreKeys = shapeKeys(CoreNotebookMetaSchema);
		const internal = [
			'schema_version',
			'preview',
			'move_id',
			'workspace_generation',
			'readme_sha256',
		];
		expect(coreKeys).toEqual(expect.arrayContaining(internal));
		expect(coreKeys.filter((key) => !internal.includes(key))).toEqual(
			shapeKeys(NotebookMetaResponseSchema),
		);
	});

	// Project omits `schema_version` and adds the request-scoped `your_role` and
	// the deployment-resolved `federation_effective`.
	it('Project omits `schema_version` and adds `your_role` + `federation_effective`', () => {
		const coreKeys = shapeKeys(CoreProjectSchema);
		const expected = [
			...coreKeys.filter((k) => k !== 'schema_version'),
			'your_role',
			'federation_effective',
		].sort();
		expect(shapeKeys(ProjectResponseSchema)).toEqual(expected);
		expect(coreKeys).toContain('schema_version');
	});

	// Public response shapes that deliberately omit internal fields. The api set
	// must equal the core set MINUS exactly the declared internal fields — this
	// catches both a new core field missing from the response AND an internal
	// field accidentally leaking into the response.
	// `security_labels` stays internal on list entries: label VALUES are only
	// shown to callers who already satisfied them, which the list projection
	// cannot know per entry — the detail routes expose them after the guard.
	it('SnapshotNotebookEntry omits exactly the internal fields from the core entry', () => {
		const coreKeys = shapeKeys(CoreSnapshotNotebookEntrySchema);
		const apiKeys = shapeKeys(SnapshotNotebookEntrySchema);
		// `jobs` is the scheduler's index; clients read definitions from the jobs routes.
		const internal = [
			'key_prefix',
			'security_labels',
			'security_labels_pending',
			'jobs',
			'move_id',
		];
		expect(coreKeys.filter((k) => !internal.includes(k))).toEqual(apiKeys);
		expect(coreKeys).toEqual(expect.arrayContaining(internal));
	});

	// The project-list response drops the nested `notebooks` roster (unbounded,
	// defeats the page cursor) and internal membership and security fields.
	// `notebook_count` stays for the summary; clients page
	// `GET /projects/{pid}/notebooks`.
	it('SnapshotProjectEntry omits internal list-filter fields from the core entry', () => {
		const coreKeys = shapeKeys(CoreSnapshotProjectEntrySchema);
		const apiKeys = shapeKeys(SnapshotProjectEntrySchema);
		const internal = [
			'notebooks',
			'default_role',
			'member_ids',
			'member_emails',
			'member_groups',
			'access',
			'access_pending',
			'security_labels',
			'security_labels_pending',
			'search_refresh',
		];
		expect(coreKeys.filter((k) => !internal.includes(k))).toEqual(apiKeys);
		expect(coreKeys).toEqual(expect.arrayContaining(internal));
	});

	it('Session omits exactly the internal fields from the core session', () => {
		// `user_id` is intentionally surfaced (the "started by" attribution UI); the
		// remaining fields are compute internals that stay server-side. The
		// lifecycle-sweep bookkeeping (`expires_at`, `last_snapshot_at`,
		// `authorization_expires_at`, `sandbox_reclaimed_at`,
		// `takeover_capture_completed_at`) stays internal until the UI surfaces the
		// deadline.
		const internalSessionFields = [
			'initiator_id',
			'isolated_editor',
			'admitted_at',
			'startup',
			'startup_completion',
			'status_changed_at',
			'stop_receipts',
			'save_dirty',
			'last_capture_attempt_at',
			'idle_timeout_ms',
			'restricted_viewer_credentials',
			'personal_oauth',
			'app_pool',
			'runtime',
			'sandbox_id',
			'kernel_auth_token',
			'publish_request_key_hash',
			'publish_draft',
			'reconnect_reference',
			'reclaim_probe_failed_since',
			'sandbox_origin_url',
			'used_fallback',
			'expires_at',
			'authorization_expires_at',
			'last_snapshot_at',
			'sandbox_reclaimed_at',
			'sandbox_deadline_at',
			'terminating_at',
			'takeover_capture_completed_at',
		];
		// These fields are resolved per request, never stored on the session.
		const responseOnlyFields = [
			'pending_publish_request_id',
			'app_assignment',
			'app_pool',
			'can',
			'links',
			'resource_path',
			'head_version_id',
			'edit_active',
		];
		const coreKeys = shapeKeys(CoreSessionSchema);
		const apiKeys = shapeKeys(SessionResponseSchema);
		expect(coreKeys.filter((k) => !internalSessionFields.includes(k))).toEqual(
			apiKeys.filter((k) => !responseOnlyFields.includes(k)),
		);
		for (const f of internalSessionFields) expect(coreKeys).toContain(f);
		for (const f of responseOnlyFields) expect(apiKeys).toContain(f);
	});

	it('Source union members match the public source variants', () => {
		expect(SourceResponseSchema.options.map(shapeKeys)).toEqual([
			shapeKeys(LocalSourceResponseSchema),
			shapeKeys(GitSourceResponseSchema),
		]);
	});
});
