import { describe, expect, it } from 'vitest';
import type {
	JobId,
	NotebookId,
	ProjectId,
	ProposalId,
	SessionId,
	SnapshotId,
	UserId,
	VersionId,
} from './ids';
import { paths } from './paths';

const pid = 'proj_01HXY11111ABCDEFGHJKMN' as ProjectId;
const nid = 'nb_01HXYZ22222PQRSTUVWXYZ' as NotebookId;
const vid = 'ver_01HXYZ33333RSTUVWXYZAB' as VersionId;
const sid = 'snap_01HXYZ9ABCDEFGHJKMNPQ' as SnapshotId;
const sessId = 'sess_01HXYZ44444CDEFGHJKMNP' as SessionId;
const proposalId = 'prop-0123456789abcdef' as ProposalId;

describe('paths', () => {
	it('system paths', () => {
		expect(paths.catalog).toMatchInlineSnapshot(`"_system/catalog.json"`);
		expect(paths.sessionsPrefix).toMatchInlineSnapshot(`"_system/sessions/"`);
		expect(paths.snapshot(sid)).toMatchInlineSnapshot(
			`"_system/snapshots/snap_01HXYZ9ABCDEFGHJKMNPQ.json"`,
		);
		expect(paths.session(pid, sessId)).toMatchInlineSnapshot(
			`"_system/sessions/proj_01HXY11111ABCDEFGHJKMN/sess_01HXYZ44444CDEFGHJKMNP.json"`,
		);
		expect(paths.sessionsForProject(pid)).toMatchInlineSnapshot(
			`"_system/sessions/proj_01HXY11111ABCDEFGHJKMN/"`,
		);
		expect(paths.eventsForDate('2025-03-05')).toMatchInlineSnapshot(`"_system/events/2025-03-05/"`);
		expect(paths.event('2025-03-05', '01HXYZ9ABCDEFGHJKMNPQRSTVW')).toMatchInlineSnapshot(
			`"_system/events/2025-03-05/01HXYZ9ABCDEFGHJKMNPQRSTVW.json"`,
		);
		expect(paths.eventIdempotency('2025-03-05', 'run/a')).toBe(
			'_system/events/2025-03-05/_idempotency/run%2Fa.json',
		);
		expect(paths.preview(pid, nid, 'abc')).toBe(
			'_system/previews/proj_01HXY11111ABCDEFGHJKMN/nb_01HXYZ22222PQRSTUVWXYZ/abc.json',
		);
		expect(paths.previewProject(pid)).toBe(
			'_system/preview-projects/proj_01HXY11111ABCDEFGHJKMN.json',
		);
		expect(paths.previewActiveProject(pid, 'work')).toBe(
			'_system/preview-active-projects/proj_01HXY11111ABCDEFGHJKMN/work.json',
		);
		expect(paths.previewReceipts(pid)).toBe(
			'_system/preview-receipts/proj_01HXY11111ABCDEFGHJKMN.json',
		);
		expect(paths.previewWork).toBe('_system/preview-work.json');
		expect(paths.previewCleanupCursor).toBe('_system/preview-cleanup-cursor.json');
		expect(paths.jobOperationClaim(pid, nid, 'job-0123456789abcdef' as JobId)).toBe(
			'_system/job-operations/proj_01HXY11111ABCDEFGHJKMN/nb_01HXYZ22222PQRSTUVWXYZ/job-0123456789abcdef.json',
		);
		expect(paths.jobOperationClaimsForProject(pid)).toBe(
			'_system/job-operations/proj_01HXY11111ABCDEFGHJKMN/',
		);
		expect(paths.jobOperationClaimsForNotebook(pid, nid)).toBe(
			'_system/job-operations/proj_01HXY11111ABCDEFGHJKMN/nb_01HXYZ22222PQRSTUVWXYZ/',
		);
		expect(paths.jobDeletionClaim(pid, nid, 'job-0123456789abcdef' as JobId)).toBe(
			'_system/job-deletions/proj_01HXY11111ABCDEFGHJKMN/nb_01HXYZ22222PQRSTUVWXYZ/job-0123456789abcdef.json',
		);
		expect(paths.jobDeletionClaimsForProject(pid)).toBe(
			'_system/job-deletions/proj_01HXY11111ABCDEFGHJKMN/',
		);
		expect(paths.jobDeletionClaimsForNotebook(pid, nid)).toBe(
			'_system/job-deletions/proj_01HXY11111ABCDEFGHJKMN/nb_01HXYZ22222PQRSTUVWXYZ/',
		);
	});

	it('project paths', () => {
		const proj = paths.project(pid);
		expect(proj.meta).toMatchInlineSnapshot(`"projects/proj_01HXY11111ABCDEFGHJKMN/project.json"`);
	});

	it('notebook paths', () => {
		const nb = paths.project(pid).notebook(nid);
		expect(nb).toMatchInlineSnapshot(`
			{
			  "agentHistory": [Function],
			  "base": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ",
			  "code": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/workspace/notebook.py",
			  "deepLinkIndex": [Function],
			  "deepLinksPrefix": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/deep-links/",
			  "deps": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/workspace/pyproject.toml",
			  "fsSnapshot": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/fs_snapshot.json",
			  "integrationSyncToken": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/integration_sync_token.json",
			  "job": [Function],
			  "jobIndex": [Function],
			  "jobIndexPrefix": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/job-index/",
			  "jobsPrefix": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/jobs/",
			  "meta": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/meta.json",
			  "previewMeta": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/preview-runtime.json",
			  "proposal": [Function],
			  "publishRequestPrefix": [Function],
			  "readme": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/README.md",
			  "source": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/source.json",
			  "thumbnail": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/thumbnail.json",
			  "thumbnailAttempt": [Function],
			  "thumbnailImage": [Function],
			  "thumbnailImages": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/thumbnails/",
			  "version": [Function],
			  "workspaceAt": [Function],
			  "workspaceCaptureIndex": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/workspace_capture_index.json",
			  "workspaceFile": [Function],
			  "workspaceMutationClaim": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/workspace_mutation_claim.json",
			  "workspacePrefix": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/workspace/",
			}
		`);
	});

	it('selects the workspace root for a published move or an unmoved notebook', () => {
		const nb = paths.project(pid).notebook(nid);
		const generation = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
		expect(nb.workspaceAt().workspacePrefix).toBe(nb.workspacePrefix);
		expect(nb.workspaceAt().workspaceFile('dir/file')).toBe(nb.workspaceFile('dir/file'));
		expect(nb.workspaceAt(generation).workspaceFile('dir/file')).toBe(
			`${nb.base}/workspace-generations/${generation}/dir/file`,
		);
	});

	it('proposal paths', () => {
		const proposal = paths.project(pid).notebook(nid).proposal(proposalId);
		expect(proposal.meta).toBe(
			'projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/proposals/prop-0123456789abcdef/proposal.json',
		);
		expect(proposal.publication).toBe(
			'projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/proposals/prop-0123456789abcdef/publication.json',
		);
		expect(proposal.change(2)).toBe(
			'projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/proposals/prop-0123456789abcdef/changes/2',
		);
		expect(paths.proposalPayloadMarker(pid, nid, proposalId)).toBe(
			'_system/proposal-payloads/proj_01HXY11111ABCDEFGHJKMN/nb_01HXYZ22222PQRSTUVWXYZ/prop-0123456789abcdef.json',
		);
	});

	it('version paths', () => {
		const ver = paths.project(pid).notebook(nid).version(vid);
		expect(ver).toMatchInlineSnapshot(`
			{
			  "capture": [Function],
			  "code": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/versions/ver_01HXYZ33333RSTUVWXYZAB/notebook.py",
			  "deps": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/versions/ver_01HXYZ33333RSTUVWXYZAB/pyproject.toml",
			  "gitFile": [Function],
			  "gitPrefix": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/versions/ver_01HXYZ33333RSTUVWXYZAB/git/",
			  "html": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/versions/ver_01HXYZ33333RSTUVWXYZAB/notebook.html",
			  "meta": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/versions/ver_01HXYZ33333RSTUVWXYZAB/version.json",
			  "session": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/versions/ver_01HXYZ33333RSTUVWXYZAB/session.json",
			  "workspaceArchive": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/versions/ver_01HXYZ33333RSTUVWXYZAB/workspace.zip",
			  "workspaceFile": [Function],
			  "workspaceManifest": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/versions/ver_01HXYZ33333RSTUVWXYZAB/workspace-manifest.json",
			  "workspacePrefix": "projects/proj_01HXY11111ABCDEFGHJKMN/notebooks/nb_01HXYZ22222PQRSTUVWXYZ/versions/ver_01HXYZ33333RSTUVWXYZAB/workspace/",
			}
		`);
	});

	it('identity() encodes a user id so a "/" or ".." segment cannot escape the identities prefix', () => {
		const key = paths.identity('../../evil' as UserId);
		expect(key.startsWith(paths.identitiesPrefix)).toBe(true);
		expect(key.slice(paths.identitiesPrefix.length)).not.toContain('/');
	});

	it('sandboxDiagnosticLease() encodes the user id within its prefix', () => {
		const key = paths.sandboxDiagnosticLease('../../evil' as UserId);
		expect(key.startsWith(paths.sandboxDiagnosticLeasesPrefix)).toBe(true);
		expect(key.slice(paths.sandboxDiagnosticLeasesPrefix.length)).not.toContain('/');
	});

	it('conversation paths encode the owner id so it cannot escape its prefix', () => {
		const owner = '../../evil@example.com' as UserId;
		const prefix = paths.conversationsForOwner(pid, owner);
		expect(prefix.startsWith(`projects/${pid}/conversations/`)).toBe(true);
		expect(prefix.slice(`projects/${pid}/conversations/`.length).slice(0, -1)).not.toContain('/');
		expect(paths.conversation(pid, owner, '01HXYZ9ABCDEFGHJKMNPQRSTVW')).toBe(
			`${prefix}01HXYZ9ABCDEFGHJKMNPQRSTVW.json`,
		);
		expect(paths.conversationIndex(pid, owner)).toBe(`${prefix}_index.json`);
		const grants = paths.chatPermissions(pid, owner);
		expect(grants.startsWith(`projects/${pid}/chat-permissions/`)).toBe(true);
		expect(grants.slice(`projects/${pid}/chat-permissions/`.length)).not.toContain('/');
	});

	it('composability — intermediate objects are reusable', () => {
		const proj = paths.project(pid);
		const nb1 = proj.notebook('nb_01AAAA00000000000000000000' as NotebookId);
		const nb2 = proj.notebook('nb_01BBBB00000000000000000000' as NotebookId);

		expect(nb1.code).not.toBe(nb2.code);
		expect(nb1.code).toContain('nb_01AAAA');
		expect(nb2.code).toContain('nb_01BBBB');

		const v1 = nb1.version('ver_01AAAA00000000000000000000' as VersionId);
		const v2 = nb1.version('ver_01BBBB00000000000000000000' as VersionId);
		expect(v1.code).not.toBe(v2.code);
	});
});
