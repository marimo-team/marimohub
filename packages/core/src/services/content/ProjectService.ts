import { chunk } from '../../batching';
import {
	readRetentionCursor,
	writeRetentionCursor,
	retentionBatch,
} from '../catalog/retentionCursor';
import { canonicalJson } from '../../internal/canonicalJson';
import { WorkingBranchStore } from './workingBranchRecords';
import { readFsSnapshot } from './filesystemSnapshots';
import { PROJECT_ACCESS_VERSION } from './projectAccess';
import type { MigrationBatch, MigrationContext } from '../catalog/MigrationService';
import { removeCompletedNotebookMove } from './notebookMoveRecord';
import { ResumableUploads } from './ResumableUploads';
import { cachedRead } from '../../async';
import { MetadataCache } from './metadataCache';
import type { ReadConsistency } from './metadataCache';
import { nextIsoTimestamp } from '../../utcDate';
import { projectActionMinRole } from '../authorization/actions';
import { tokenGrantAllowsProject } from '../../tokenGrants';
import { ThumbnailService } from './ThumbnailService';
import type { Bucket } from '../../ports/bucket';
import { effectiveRole, isSuperAdmin, roleAtLeast, subjectDefaultRole } from '../../authz';
import { AuthorizationService } from '../authorization/AuthorizationService';
import { filterByLabelConstraints } from '../authorization/labelFilter';
import type {
	AuthorizationPolicy,
	AuthorizationSubject,
	ResourceSecurityPolicy,
} from '../authorization/AuthorizationService';
import {
	describeMemberSelector,
	memberRefMatchesSelector,
	normalizeEmail,
} from '../../identityMatch';
import type { MemberSelector } from '../../identityMatch';
import { forEachWithConcurrency, mapWithConcurrency } from '../../concurrency';
import { BUCKET_SCAN_CONCURRENCY, METADATA_CACHE_MAX_ENTRIES } from '../../constants';
import type { AssignableRole, Role } from '../../constants';
import { Millis } from '../../duration';
import {
	assertVersionMatch,
	ConflictError,
	ForbiddenError,
	NotFoundError,
	PreconditionFailedError,
	ValidationError,
} from '../../errors';
import { createProjectId, createSnapshotId, NotebookId, ProjectId, SYSTEM_ACTOR } from '../../ids';
import type { SnapshotId, UserId } from '../../ids';
import { noopMetrics } from '../../ports/metrics';
import type { Metrics } from '../../ports/metrics';
import { paths } from '../../paths';
import { logOperationalError } from '../../operationalLog';
import { metricsObserver, saga } from '../../saga';
import {
	assertAssignableRole,
	parseStored,
	ProjectMemberSchema,
	ProjectSchema,
	readStored,
	toPublicProjectEntry,
} from '../../schema';
import { normalizeSecurityLabels } from '../../securityLabels';
import type { ResourceSecurityLabels } from '../../securityLabels';
import type {
	Project,
	ProjectFederation,
	ProjectMember,
	PublicProjectEntry,
	Snapshot,
	SnapshotProjectEntry,
} from '../../schema';
import type { CatalogService } from '../catalog/CatalogService';
import type { SnapshotCacheEntry } from '../catalog/snapshotCache';
import { projectedRole, accessProjection } from '../catalog/snapshotCache';
import { mutateObject, mutateObjectWithOutcome, withCasRetry } from '../catalog/cas';
import { deleteByPrefix, listAllKeys, listAllPrefixes } from '../catalog/storage';
import { AppPoolStore } from '../runtime/AppPoolStore';
import { loadProjectCatalogPatch, projectCatalogPatch } from './catalogProjection';
import { DeepLinkService } from './DeepLinkService';
import { createListFilter, tagsMatchFilters } from './listFilters';
import type { ProjectListFilters } from './listFilters';

/** Grace period before a soft-deleted project's storage is purged by the GC sweep. */
export const DEFAULT_DELETED_PROJECT_RETENTION_MS = Millis.days(30);

export interface CreateProjectInput {
	name: string;
	description: string;
	tags?: string[];
	federation?: ProjectFederation;
}

export interface UpdateProjectInput {
	scheduling_metadata?: Project['scheduling_metadata'] | null;
	default_role?: Project['default_role'];
	name?: string;
	description?: string;
	tags?: string[];
	federation?: ProjectFederation | null;
}

/**
 * A known email prevents an id add from duplicating a pending invite.
 * Only the user id is stored in that case.
 */
export type NewMember = { user_id: UserId; email?: string } | { email: string } | { group: string };

export interface MemberMutationResult {
	project: Project;
	mutationId: SnapshotId;
}

export interface ExistingMemberMutationResult extends MemberMutationResult {
	previousMember: ProjectMember;
}

export interface UpdatedMemberMutationResult extends ExistingMemberMutationResult {
	member: ProjectMember;
}

export interface ProjectDeleteMutationResult {
	project: Project;
	mutationId: SnapshotId;
}

export type InviteIdentityResolver = (
	emails: readonly string[],
) => Promise<ReadonlyMap<string, { id: UserId }>>;

export interface ClaimedInviteRows {
	members: readonly ProjectMember[];
	claimedRows: number;
	userIdsByEmail: ReadonlyMap<string, UserId>;
}

const EMPTY_EMAIL_CLAIMS: ReadonlyMap<string, UserId> = new Map();

function hasInviteRows(members: readonly ProjectMember[]): boolean {
	return members.some((member) => member.email !== undefined);
}

function noInviteClaims(members: readonly ProjectMember[]): ClaimedInviteRows {
	return { members, claimedRows: 0, userIdsByEmail: EMPTY_EMAIL_CLAIMS };
}

function higherRole(a: Role, b: Role): Role {
	return roleAtLeast(a, b) ? a : b;
}

function inviteEmail(email: string | undefined): string {
	if (email === undefined) throw new ValidationError('Expected an email invitation.');
	return email;
}

function selectorAfterClaims(member: ProjectMember, claimed: ClaimedInviteRows): MemberSelector {
	if (member.group !== undefined) return { group: member.group };
	if (member.user_id !== undefined) return member.user_id;
	const email = inviteEmail(member.email);
	return claimed.userIdsByEmail.get(normalizeEmail(email)) ?? email;
}

function sameValues(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	if (a === b) return true;
	if (a === undefined || b === undefined || a.length !== b.length) return false;
	return a.every((value, index) => value === b[index]);
}

async function resolveInviteRows(
	members: readonly ProjectMember[],
	resolveIdentitiesByEmail: InviteIdentityResolver,
): Promise<ClaimedInviteRows> {
	const emails = [
		...new Set(
			members.flatMap((member) =>
				member.email === undefined ? [] : [normalizeEmail(member.email)],
			),
		),
	];
	const resolved = await resolveIdentitiesByEmail(emails);
	const userIdsByEmail = new Map<string, UserId>();
	for (const email of emails) {
		const identity = resolved.get(email);
		if (identity !== undefined) userIdsByEmail.set(email, identity.id);
	}

	const directUserIds = new Set(
		members.flatMap((member) => (member.user_id === undefined ? [] : [member.user_id])),
	);
	const output: ProjectMember[] = [];
	const outputIndexByUserId = new Map<UserId, number>();
	const pendingRoles = new Map<UserId, Role>();
	let claimedRows = 0;

	for (const member of members) {
		if (member.group !== undefined) {
			output.push(member);
			continue;
		}
		if (member.user_id !== undefined) {
			const pendingRole = pendingRoles.get(member.user_id);
			const index = output.length;
			output.push({
				user_id: member.user_id,
				role: pendingRole ? higherRole(member.role, pendingRole) : member.role,
			});
			if (!outputIndexByUserId.has(member.user_id)) outputIndexByUserId.set(member.user_id, index);
			pendingRoles.delete(member.user_id);
			continue;
		}

		const email = normalizeEmail(inviteEmail(member.email));
		const userId = userIdsByEmail.get(email);
		if (userId === undefined) {
			output.push(member);
			continue;
		}

		claimedRows++;
		const existingIndex = outputIndexByUserId.get(userId);
		if (existingIndex !== undefined) {
			const existing = output[existingIndex];
			output[existingIndex] = { user_id: userId, role: higherRole(existing.role, member.role) };
		} else if (directUserIds.has(userId)) {
			const pendingRole = pendingRoles.get(userId);
			pendingRoles.set(userId, pendingRole ? higherRole(pendingRole, member.role) : member.role);
		} else {
			outputIndexByUserId.set(userId, output.length);
			output.push({ user_id: userId, role: member.role });
		}
	}

	return { members: output, claimedRows, userIdsByEmail };
}

export async function claimInviteRows(
	members: readonly ProjectMember[],
	resolveIdentitiesByEmail: InviteIdentityResolver,
): Promise<ClaimedInviteRows> {
	return hasInviteRows(members)
		? resolveInviteRows(members, resolveIdentitiesByEmail)
		: noInviteClaims(members);
}

function normalizeProjectName(name: string): string {
	const normalized = name.replaceAll(/[\p{Cc}\p{Cf}]/gu, '');
	if (normalized.trim().length === 0) {
		throw new ValidationError('Project name must contain a visible character.');
	}
	return normalized;
}

export class ProjectService {
	private readonly projectCache: MetadataCache<Project>;

	constructor(
		private readonly bucket: Bucket,
		private readonly catalog: CatalogService,
		private readonly metrics: Metrics = noopMetrics,
		private readonly resolveIdentitiesByEmail: InviteIdentityResolver = async () => new Map(),
		private readonly deepLinks = new DeepLinkService(bucket, metrics),
	) {
		this.projectCache = new MetadataCache(bucket, METADATA_CACHE_MAX_ENTRIES, undefined, metrics, {
			cache: 'project',
			service: 'ProjectService',
		});
	}

	async accessCandidateIds(
		subject: AuthorizationSubject,
		authz: AuthorizationService,
		limit = Infinity,
	): Promise<readonly ProjectId[]> {
		const entry = await this.catalog.getCurrentSnapshotEntry();
		const candidates = authz.isSuperAdmin(subject)
			? undefined
			: entry.accessCandidatesFor(subject, authz.hasDefaultProjectRole(subject));
		const ids: ProjectId[] = [];
		for (const project of entry.snapshot.projects) {
			if (ids.length >= limit) break;
			if (project.status === 'active' && (!candidates || candidates.has(project.id)))
				ids.push(project.id);
		}
		return ids;
	}

	/** Apply role, token, and label restrictions before the caller paginates. */
	async listProjects(
		filter?: ProjectListFilters<Project['status']> & {
			subject: AuthorizationSubject;
			policy?: AuthorizationPolicy;
			resourceSecurity?: ResourceSecurityPolicy;
			action?: 'project.read' | 'app.read' | 'notebook.manage' | 'notebook.write';
			loadedProjects?: Map<ProjectId, Promise<Project>>;
			snapshotEntry?: SnapshotCacheEntry;
		},
	): Promise<PublicProjectEntry[]> {
		const authz = filter
			? new AuthorizationService(filter.policy, filter.resourceSecurity)
			: undefined;
		const action = filter?.action ?? 'project.read';
		if (filter && authz && !authz.credentialAllowsAction(filter.subject, action)) {
			throw new ForbiddenError('Token grant does not permit project listing');
		}
		const loaded = filter?.loadedProjects ?? new Map<ProjectId, Promise<Project>>();
		const loadProject = (id: ProjectId) =>
			cachedRead(loaded, id, () => this.getProject(id, { consistency: 'validated' }));
		const snapshotEntry = filter?.snapshotEntry ?? (await this.catalog.getCurrentSnapshotEntry());
		const snapshot = snapshotEntry.snapshot;
		const candidates =
			filter && !isSuperAdmin(filter.subject, filter.policy?.superAdmins)
				? snapshotEntry.accessCandidatesFor(
						filter.subject,
						subjectDefaultRole(filter.subject, filter.policy) !== null,
					)
				: undefined;
		const matching = snapshot.projects
			.filter((entry) => !candidates || candidates.has(entry.id))
			.filter(
				createListFilter<SnapshotProjectEntry>(
					filter,
					(project) => [project.name, project.description],
					{ allowUnknownTags: true },
				),
			);
		// Resolve legacy tags after authorization, reusing metadata reads for roles and labels.
		const publicEntries = async (entries: SnapshotProjectEntry[]) => {
			const resolved = await mapWithConcurrency(entries, BUCKET_SCAN_CONCURRENCY, async (entry) => {
				let tags = entry.tags;
				if (tags === undefined) {
					try {
						tags = (await loadProject(entry.id)).tags;
					} catch (error) {
						if (!(error instanceof NotFoundError)) throw error;
						tags = [];
					}
				}
				return toPublicProjectEntry({ ...entry, tags });
			});
			return resolved.filter((entry) => tagsMatchFilters(entry.tags, filter ?? {}));
		};
		if (!filter || !authz) return publicEntries(matching);
		// Filter before pagination so hidden projects cannot affect counts or cursors.
		const admitted = await mapWithConcurrency(matching, BUCKET_SCAN_CONCURRENCY, async (entry) => {
			const grant = 'credential' in filter.subject ? filter.subject.credential.grant : undefined;
			if (!tokenGrantAllowsProject(grant, entry.id)) return false;
			const role = await this.entryRole(entry, { ...filter, loadProject });
			return roleAtLeast(role, projectActionMinRole(action));
		});
		const visible = matching.filter((_, index) => admitted[index]);
		return publicEntries(
			await filterByLabelConstraints(
				authz,
				filter.subject,
				visible,
				async (entry) => (await loadProject(entry.id)).security_labels ?? null,
				action,
			),
		);
	}

	private async entryRole(
		entry: SnapshotProjectEntry,
		{
			subject,
			policy,
			loadProject = (id: ProjectId) => this.getProject(id, { consistency: 'validated' }),
		}: {
			subject: AuthorizationSubject;
			policy?: AuthorizationPolicy;
			loadProject?: (id: ProjectId) => Promise<Project>;
		},
	): Promise<Role | null> {
		if (isSuperAdmin(subject, policy?.superAdmins) || entry.owner === subject.id) return 'admin';
		const role = projectedRole(entry, subject, policy);
		if (role !== undefined) return role;
		try {
			return effectiveRole(await loadProject(entry.id), subject, policy);
		} catch (error) {
			if (error instanceof NotFoundError) return null;
			throw error;
		}
	}

	async isAppOnly(subject: AuthorizationSubject, policy?: AuthorizationPolicy): Promise<boolean> {
		if (isSuperAdmin(subject, policy?.superAdmins)) return false;
		const fallback = subjectDefaultRole(subject, policy);
		if (!(await this.bucket.head(paths.catalog))) return fallback === 'app-user';
		const snapshotEntry = await this.catalog.getCurrentSnapshotEntry();
		const { projects } = snapshotEntry.snapshot;
		if (projects.some((entry) => entry.status !== 'deleted' && entry.owner === subject.id))
			return false;
		const candidates = snapshotEntry.accessCandidatesFor(subject, fallback !== null);
		function* relevantProjects() {
			for (const entry of projects) {
				if (entry.status !== 'deleted' && candidates.has(entry.id)) yield entry;
			}
		}
		let foundAppRole = fallback === 'app-user';
		for (const batch of chunk(relevantProjects(), BUCKET_SCAN_CONCURRENCY)) {
			const roles = await mapWithConcurrency(batch, BUCKET_SCAN_CONCURRENCY, (entry) =>
				this.entryRole(entry, { subject, policy }),
			);
			if (roles.some((role) => roleAtLeast(role, 'viewer'))) return false;
			foundAppRole ||= roles.includes('app-user');
		}
		return foundAppRole;
	}

	async getProject(
		id: ProjectId,
		options: { consistency?: ReadConsistency } = {},
	): Promise<Project> {
		const project = await this.findProject(id, options);
		if (!project) throw new NotFoundError(`Project ${id} not found`);
		return project;
	}

	async findProject(
		id: ProjectId,
		options: { consistency?: ReadConsistency } = {},
	): Promise<Project | null> {
		const key = paths.project(id).meta;
		return this.projectCache.read(
			[key],
			(object) => readStored(ProjectSchema, object, key),
			options.consistency,
		);
	}

	async createProject(
		input: CreateProjectInput,
		actor: UserId,
		requestedId?: ProjectId,
	): Promise<Project> {
		const id = requestedId === undefined ? createProjectId() : ProjectId.parse(requestedId);
		const key = paths.project(id).meta;
		if (requestedId && (await this.catalog.getCurrentSnapshotEntry()).byProjectId.has(id))
			throw new ConflictError('Project already exists');
		let preparedEtag: string | undefined;
		const now = new Date().toISOString();
		const name = normalizeProjectName(input.name);

		let project: Project = {
			schema_version: 1,
			id,
			name,
			description: input.description,
			owner: actor,
			members: [{ user_id: actor, role: 'admin' }],
			status: 'active',
			created_at: now,
			updated_at: now,
			tags: input.tags ?? [],
			federation: input.federation,
		};

		// Keep host-selected metadata after an interrupted create so the same owner can resume.
		await saga(metricsObserver(this.metrics, 'saga.project_create'))
			.step('write_meta', {
				do: async () => {
					try {
						const written = await this.bucket.put(key, JSON.stringify(project), {
							onlyIfNotExists: true,
						});
						preparedEtag = written.etag;
					} catch (error) {
						if (!(error instanceof PreconditionFailedError)) throw error;
						const existing = requestedId && (await this.bucket.get(key));
						if (!existing) throw new ConflictError('Project already exists');
						const stored = await readStored(ProjectSchema, existing, key);
						if (
							canonicalJson(stored) !==
							canonicalJson({
								...project,
								created_at: stored.created_at,
								updated_at: stored.created_at,
							})
						)
							throw new ConflictError('Project already exists');
						project = stored;
						preparedEtag = existing.etag;
					}
				},
				compensate: requestedId
					? undefined
					: async () => {
							if (!(await this.catalog.getCurrentSnapshotEntry()).byProjectId.has(id))
								await this.bucket.delete(key);
						},
			})
			.step('catalog', () =>
				this.catalog.mutateSnapshot(
					'project.create',
					actor,
					async (snap: Snapshot) => {
						if (snap.projects.some((entry) => entry.id === id))
							throw new ConflictError('Project already exists');
						if (requestedId && (await this.bucket.head(key))?.etag !== preparedEtag)
							throw new ConflictError('Project changed during creation');
						return {
							...snap,
							projects: [
								...snap.projects,
								{
									...projectCatalogPatch(project, project),
									id,
									owner: actor,
									created_at: project.created_at,
									notebook_count: 0,
									notebooks: [],
								},
							],
						};
					},
					{ project_id: id },
				),
			)
			.run();

		return project;
	}

	async updateProject(
		id: ProjectId,
		input: UpdateProjectInput,
		actor: UserId,
		expectedVersion?: string,
	): Promise<Project> {
		const key = paths.project(id).meta;
		const name = input.name === undefined ? undefined : normalizeProjectName(input.name);
		let accessMutation: SnapshotId | undefined;
		if (input.default_role !== undefined) {
			const current = await this.getProject(id);
			assertVersionMatch(current.updated_at, expectedVersion);
			if (current.status === 'deleted') throw new NotFoundError(`Project ${id} not found`);
			accessMutation = await this.parkAccess(id, actor);
		}

		let updated: Project;
		let writeMayHaveCommitted = false;
		try {
			updated = await mutateObject(
				this.bucket,
				key,
				(raw) => parseStored(ProjectSchema, raw, key),
				(current) => {
					assertVersionMatch(current.updated_at, expectedVersion);
					if (current.status === 'deleted') {
						throw new NotFoundError(`Project ${id} not found`);
					}
					writeMayHaveCommitted = true;
					return {
						...current,
						name: name ?? current.name,
						description: input.description ?? current.description,
						tags: input.tags ?? current.tags,
						scheduling_metadata:
							input.scheduling_metadata === null
								? undefined
								: (input.scheduling_metadata ?? current.scheduling_metadata),
						default_role: input.default_role ?? current.default_role,
						federation:
							input.federation === undefined ? current.federation : (input.federation ?? undefined),
						updated_at: nextIsoTimestamp(current.updated_at, new Date().toISOString()),
					};
				},
				{
					notFound: () => new NotFoundError(`Project ${id} not found`),
					onConflict: () => {
						writeMayHaveCommitted = false;
					},
				},
			);
		} catch (error) {
			// Only a confirmed CAS conflict rules out a commit after the callback returns.
			// Storage failures can arrive after a write and must keep their marker.
			if (accessMutation && !writeMayHaveCommitted) {
				await this.unparkAccess(id, actor, accessMutation);
			}
			throw error;
		}

		await this.syncProjectEntry('project.update', actor, id, accessMutation);

		return updated;
	}

	/**
	 * Set or clear the project's security labels (`labels: undefined` clears).
	 *
	 * The authoritative record and the snapshot projection cannot be written
	 * atomically, so the flow fails closed by ordering: (1) park the projection
	 * at INDETERMINATE (list decisions then defer to the authoritative record),
	 * (2) write the authoritative `project.json`, (3) write the final
	 * projection. A crash between any two steps leaves the projection
	 * indeterminate, never wrong — and every routine projection write
	 * (`projectCatalogPatch`) self-heals it afterwards. The two snapshot commits
	 * produce the durable audit trail: `project.security_labels.pending` and
	 * `project.security_labels` (with the old and new labels in its context).
	 */
	async setSecurityLabels(
		id: ProjectId,
		labels: ResourceSecurityLabels | undefined,
		actor: UserId,
		expectedVersion?: string,
	): Promise<Project> {
		const key = paths.project(id).meta;
		const normalized = labels === undefined ? undefined : normalizeSecurityLabels(labels);
		// A stale precondition is checked BEFORE parking the projection so a
		// rejected request never leaves the entry indeterminate; the CAS callback
		// repeats the authoritative check.
		if (expectedVersion !== undefined) {
			assertVersionMatch((await this.getProject(id)).updated_at, expectedVersion);
		}

		// Park the projection at indeterminate AND mark the mutation in flight:
		// the marker keeps concurrent routine projections from resurrecting the
		// pre-mutation labels before finalization clears it.
		await this.catalog.updateProjectEntry(
			'project.security_labels.pending',
			actor,
			id,
			() => ({ security_labels: undefined, security_labels_pending: true }),
			{ project_id: id },
		);

		let previous: ResourceSecurityLabels | null = null;
		let updated: Project;
		try {
			updated = await mutateObject(
				this.bucket,
				key,
				(raw) => parseStored(ProjectSchema, raw, key),
				(current) => {
					assertVersionMatch(current.updated_at, expectedVersion);
					if (current.status === 'deleted') {
						throw new NotFoundError(`Project ${id} not found`);
					}
					previous = current.security_labels ?? null;
					const { security_labels: _cleared, ...rest } = current;
					return {
						...rest,
						...(normalized !== undefined ? { security_labels: normalized } : {}),
						updated_at: nextIsoTimestamp(current.updated_at, new Date().toISOString()),
					};
				},
				{ notFound: () => new NotFoundError(`Project ${id} not found`) },
			);
		} catch (err) {
			// These are thrown by the callback BEFORE the conditional put (a lost
			// CAS is retried, and a failed put surfaces as its own error), so the
			// authoritative record is untouched and the parked projection can be
			// re-derived from it. Any other failure is ambiguous — the put may have
			// committed — and must leave the projection indeterminate.
			if (err instanceof PreconditionFailedError || err instanceof NotFoundError) {
				await this.unparkSecurityLabels(id, actor);
			}
			throw err;
		}

		await this.catalog.updateProjectEntry(
			'project.security_labels',
			actor,
			id,
			(entry) =>
				loadProjectCatalogPatch(this.bucket, id, entry, {
					finalizeSecurityLabels: true,
				}),
			{
				project_id: id,
				previous_labels: previous,
				next_labels: normalized ?? null,
			},
		);

		return updated;
	}

	/**
	 * Restore a determinate projection after a label mutation was rejected
	 * between parking and its authoritative write. Re-projecting the record
	 * (rather than restoring the labels captured at park time) stays correct
	 * when the rejection was caused by another label mutation that has already
	 * committed its record but not yet finalized. A failed rollback is logged,
	 * not raised: the projection is merely still indeterminate, and the caller
	 * must see the original rejection.
	 */
	private async unparkSecurityLabels(id: ProjectId, actor: UserId): Promise<void> {
		try {
			await this.catalog.updateProjectEntry(
				'project.security_labels.rollback',
				actor,
				id,
				(entry) =>
					loadProjectCatalogPatch(this.bucket, id, entry, {
						finalizeSecurityLabels: true,
					}),
				{ project_id: id },
			);
		} catch (err) {
			logOperationalError(
				'security_labels_rollback_failed',
				{ operation: 'project.security_labels.rollback', project_id: id },
				err,
			);
		}
	}

	/**
	 * Add a member at `role`, identified by user id (known user) or email (pending
	 * invite for someone who hasn't logged in yet — see ProjectMemberSchema).
	 * 409 if any of the person's identifiers is already on the roster.
	 */
	async addMember(
		id: ProjectId,
		member: NewMember,
		role: AssignableRole,
		actor: UserId,
	): Promise<Project> {
		return (await this.addMemberWithMutation(id, member, role, actor)).project;
	}

	async addMemberWithMutation(
		id: ProjectId,
		member: NewMember,
		role: AssignableRole,
		actor: UserId,
	): Promise<MemberMutationResult> {
		assertAssignableRole(role);
		if ('group' in member) {
			const row = ProjectMemberSchema.safeParse({ ...member, role });
			if (!row.success) throw new ValidationError('Invalid group member');
			return this.writeMembers(
				id,
				(_current, claimed) => {
					if (claimed.members.some((m) => m.group === member.group))
						throw new ConflictError(`group ${member.group} is already a member of project ${id}`);
					return [...claimed.members, row.data];
				},
				actor,
			);
		}
		const userId = 'user_id' in member ? member.user_id : undefined;
		const email = member.email !== undefined ? normalizeEmail(member.email) : undefined;
		const { project, mutationId } = await this.writeMembers(
			id,
			(_current, claimed) => {
				const claimedUserId =
					userId ?? (email === undefined ? undefined : claimed.userIdsByEmail.get(email));
				const duplicate = claimed.members.some(
					(m) =>
						(claimedUserId !== undefined && m.user_id === claimedUserId) ||
						(email !== undefined && m.email === email),
				);
				if (duplicate) {
					throw new ConflictError(`${userId ?? email} is already a member of project ${id}`);
				}
				const row: ProjectMember =
					userId !== undefined ? { user_id: userId, role } : { email: inviteEmail(email), role };
				return [...claimed.members, row];
			},
			actor,
		);
		return { project, mutationId };
	}

	/**
	 * Change a member's role by user id, email, or group selector. 404 if
	 * not a member. The owner's membership is immutable (they are implicitly
	 * admin), which keeps at least one admin on the project at all times.
	 */
	async updateMemberRole(
		id: ProjectId,
		selector: MemberSelector,
		role: AssignableRole,
		actor: UserId,
	): Promise<Project> {
		return (await this.updateMemberRoleWithMutation(id, selector, role, actor)).project;
	}

	async updateMemberRoleWithMutation(
		id: ProjectId,
		selector: MemberSelector,
		role: AssignableRole,
		actor: UserId,
	): Promise<UpdatedMemberMutationResult> {
		assertAssignableRole(role);
		let previousMember: ProjectMember | undefined;
		let member: ProjectMember | undefined;
		const { project, mutationId } = await this.writeMembers(
			id,
			(current, claimed) => {
				if (typeof selector === 'string' && selector === current.owner) {
					throw new ConflictError(`Cannot change the role of the project owner`);
				}
				previousMember = current.members.find((m) => memberRefMatchesSelector(m, selector));
				if (!previousMember) {
					throw new NotFoundError(
						`${describeMemberSelector(selector)} is not a member of project ${id}`,
					);
				}
				const claimedSelector = selectorAfterClaims(previousMember, claimed);
				const members = claimed.members.map((m) =>
					memberRefMatchesSelector(m, claimedSelector) ? { ...m, role } : m,
				);
				member = members.find((candidate) => memberRefMatchesSelector(candidate, claimedSelector));
				return members;
			},
			actor,
		);
		return { project, mutationId, previousMember: previousMember!, member: member! };
	}

	/**
	 * Remove a member by user id, email, or group selector. 404 if not a member; the owner cannot
	 * be removed.
	 */
	async removeMember(id: ProjectId, selector: MemberSelector, actor: UserId): Promise<Project> {
		return (await this.removeMemberWithMutation(id, selector, actor)).project;
	}

	async removeMemberWithMutation(
		id: ProjectId,
		selector: MemberSelector,
		actor: UserId,
	): Promise<ExistingMemberMutationResult> {
		let previousMember: ProjectMember | undefined;
		const { project, mutationId } = await this.writeMembers(
			id,
			(current, claimed) => {
				if (typeof selector === 'string' && selector === current.owner) {
					throw new ConflictError(`Cannot remove the project owner`);
				}
				previousMember = current.members.find((m) => memberRefMatchesSelector(m, selector));
				if (!previousMember) {
					throw new NotFoundError(
						`${describeMemberSelector(selector)} is not a member of project ${id}`,
					);
				}
				const claimedSelector = selectorAfterClaims(previousMember, claimed);
				return claimed.members.filter((m) => !memberRefMatchesSelector(m, claimedSelector));
			},
			actor,
		);
		return { project, mutationId, previousMember: previousMember! };
	}

	private async parkAccess(id: ProjectId, actor: UserId): Promise<SnapshotId> {
		const mutation = createSnapshotId();
		await this.catalog.updateProjectEntry('project.access.pending', actor, id, (entry) => ({
			access: undefined,
			access_pending: [...(entry.access_pending ?? []), mutation],
		}));
		return mutation;
	}

	private async unparkAccess(id: ProjectId, actor: UserId, mutation: SnapshotId): Promise<void> {
		try {
			await this.catalog.updateProjectEntry('project.access.rollback', actor, id, async (entry) => {
				const patch = await loadProjectCatalogPatch(this.bucket, id, entry, {
					finalizeAccess: mutation,
				});
				if (patch) return patch;
				const pending = entry.access_pending?.filter((id) => id !== mutation);
				return { access: undefined, access_pending: pending?.length ? pending : undefined };
			});
		} catch (error) {
			logOperationalError(
				'access_rollback_failed',
				{ operation: 'project.access.rollback', project_id: id },
				error,
			);
		}
	}

	async migrateAccessSummaries({
		cursor,
		signal,
		force = false,
	}: MigrationContext & { force?: boolean } = {}): Promise<MigrationBatch> {
		let result: MigrationBatch = { done: false, cursor };
		await this.catalog.mutateSnapshot('project.access.rebuild', SYSTEM_ACTOR, async (snapshot) => {
			signal?.throwIfAborted();
			const remaining = snapshot.projects
				.filter((entry) => cursor === undefined || entry.id > cursor)
				.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
			const batch = remaining.slice(0, 25);
			await mapWithConcurrency(batch, BUCKET_SCAN_CONCURRENCY, async (entry) => {
				signal?.throwIfAborted();
				if (entry.access_pending?.length) {
					entry.access = undefined;
					return;
				}
				// Keep summaries from newer writers; re-project ones current readers distrust,
				// such as unmarked summaries from older builds.
				if (
					!force &&
					((entry.access?.version ?? 0) > PROJECT_ACCESS_VERSION ||
						accessProjection(entry) !== undefined)
				)
					return;
				const patch = await loadProjectCatalogPatch(this.bucket, entry.id, entry);
				if (!patch) {
					if (entry.status === 'deleted') return;
					throw new NotFoundError(`Project ${entry.id} metadata not found`);
				}
				Object.assign(entry, patch);
			});
			signal?.throwIfAborted();
			result =
				remaining.length > batch.length
					? { done: false, cursor: batch[batch.length - 1].id, progress: { delta: batch.length } }
					: { done: true, progress: { delta: batch.length } };
			return snapshot;
		});
		return result;
	}

	async rebuildAccessSummaries(): Promise<void> {
		let result: MigrationBatch = { done: false };
		while (!result.done)
			result = await this.migrateAccessSummaries({ cursor: result.cursor, force: true });
	}

	private syncProjectEntry(
		operation: string,
		actor: UserId,
		id: ProjectId,
		accessMutation?: SnapshotId,
	): Promise<Snapshot> {
		return this.catalog.updateProjectEntry(operation, actor, id, (entry) =>
			loadProjectCatalogPatch(this.bucket, id, entry, {
				finalizeAccess: accessMutation,
			}),
		);
	}

	private async writeMembers(
		id: ProjectId,
		deriveMembers: (current: Project, claimed: ClaimedInviteRows) => ProjectMember[],
		actor: UserId,
	): Promise<MemberMutationResult> {
		const { project: updated, accessMutation } = await this.mutateMemberObject(id, deriveMembers, {
			actor,
		});
		const snapshot = await this.syncProjectEntry('project.members', actor, id, accessMutation);
		return { project: updated, mutationId: snapshot.snapshot_id };
	}

	private async mutateMemberObject(
		id: ProjectId,
		deriveMembers: (current: Project, claimed: ClaimedInviteRows) => ProjectMember[],
		options: {
			actor?: UserId;
			skipIfNoClaims?: boolean;
			resolveIdentitiesByEmail?: InviteIdentityResolver;
		} = {},
	): Promise<{
		project: Project;
		claimedRows: number;
		written: boolean;
		accessMutation?: SnapshotId;
	}> {
		const key = paths.project(id).meta;
		let accessMutation: SnapshotId | undefined;
		return withCasRetry(this.bucket, async (cas) => {
			const object = await this.bucket.get(key);
			if (!object) throw new NotFoundError(`Project ${id} not found`);
			const current = await readStored(ProjectSchema, object, key);
			if (current.status === 'deleted') throw new NotFoundError(`Project ${id} not found`);
			const claimed = hasInviteRows(current.members)
				? await resolveInviteRows(
						current.members,
						options.resolveIdentitiesByEmail ?? this.resolveIdentitiesByEmail,
					)
				: noInviteClaims(current.members);
			if (options.skipIfNoClaims && claimed.claimedRows === 0) {
				return { project: current, claimedRows: 0, written: false, accessMutation };
			}
			const updated = {
				...current,
				members: deriveMembers(current, claimed),
				updated_at: nextIsoTimestamp(current.updated_at, new Date().toISOString()),
			};
			accessMutation ??= await this.parkAccess(id, options.actor ?? SYSTEM_ACTOR);
			await cas.put(key, JSON.stringify(updated), { onlyIfEtagMatches: object.etag });
			return { project: updated, claimedRows: claimed.claimedRows, written: true, accessMutation };
		});
	}

	private async claimProjectInvites(
		candidate: SnapshotProjectEntry,
		resolveIdentitiesByEmail: InviteIdentityResolver,
	): Promise<number> {
		try {
			const result = await this.mutateMemberObject(
				candidate.id,
				(_current, claimed) => [...claimed.members],
				{
					skipIfNoClaims: true,
					resolveIdentitiesByEmail,
				},
			);
			const projection = projectCatalogPatch(result.project, candidate);
			const projectionIsCurrent =
				sameValues(candidate.member_ids, projection.member_ids) &&
				sameValues(candidate.member_emails, projection.member_emails) &&
				sameValues(candidate.member_groups, projection.member_groups);
			if (!result.written && !result.accessMutation && projectionIsCurrent) return 0;
			await this.syncProjectEntry(
				result.written ? 'project.members.claim' : 'project.members.repair',
				SYSTEM_ACTOR,
				candidate.id,
				result.accessMutation,
			);
			return result.claimedRows;
		} catch (error) {
			if (error instanceof NotFoundError) return 0;
			throw error;
		}
	}

	async claimPendingInvites(): Promise<number> {
		const snapshot = await this.catalog.getCurrentSnapshot();
		const candidates = snapshot.projects.filter(
			(project) => project.status !== 'deleted' && (project.member_emails?.length ?? 0) > 0,
		);
		if (candidates.length === 0) return 0;
		const candidateEmails = [
			...new Set(candidates.flatMap((project) => project.member_emails ?? []).map(normalizeEmail)),
		];
		const resolved = await this.resolveIdentitiesByEmail(candidateEmails);
		const resolveFromSweep: InviteIdentityResolver = async () => resolved;
		const claimed = await mapWithConcurrency(candidates, BUCKET_SCAN_CONCURRENCY, (project) =>
			this.claimProjectInvites(project, resolveFromSweep),
		);
		return claimed.reduce((total, count) => total + count, 0);
	}

	/**
	 * Soft-delete a project: flip `status` to 'deleted' and hide it from listings.
	 * The bytes are retained until {@link sweepDeletedProjects} purges them after
	 * the grace period, so an accidental delete is recoverable in the meantime.
	 * Mirrors `NotebookService.deleteNotebook`.
	 */
	async deleteProject(id: ProjectId, actor: UserId, expectedVersion?: string): Promise<void> {
		await this.deleteProjectWithMutation(id, actor, expectedVersion);
	}

	async deleteProjectWithMutation(
		id: ProjectId,
		actor: UserId,
		expectedVersion?: string,
	): Promise<ProjectDeleteMutationResult | null> {
		const key = paths.project(id).meta;
		const { value: updated, written } = await mutateObjectWithOutcome(
			this.bucket,
			key,
			(raw) => parseStored(ProjectSchema, raw, key),
			(current) => {
				assertVersionMatch(current.updated_at, expectedVersion);
				if (current.status === 'deleted') return null;
				return {
					...current,
					status: 'deleted' as const,
					updated_at: new Date().toISOString(),
				};
			},
			{ notFound: () => new NotFoundError(`Project ${id} not found`) },
		);
		const retireThumbnails = async () => {
			try {
				const notebooks =
					(await this.catalog.getCurrentSnapshot()).projects.find((p) => p.id === id)?.notebooks ??
					[];
				await mapWithConcurrency(notebooks, BUCKET_SCAN_CONCURRENCY, (nb) =>
					ThumbnailService.retire(this.bucket, id, nb.id).catch((error: unknown) => {
						logOperationalError(
							'thumbnails.cleanup_failed',
							{ operation: 'retire', project_id: id, notebook_id: nb.id },
							error,
						);
					}),
				);
			} catch (error) {
				logOperationalError(
					'thumbnails.cleanup_failed',
					{ operation: 'retireProject', project_id: id },
					error,
				);
			}
		};
		const snapshot = await this.catalog.updateProjectEntry(
			'project.delete',
			actor,
			id,
			async (entry) =>
				(await loadProjectCatalogPatch(this.bucket, id, entry)) ??
				projectCatalogPatch(updated, entry),
		);

		await this.retireAppPoolsForDeletion(id);
		await new WorkingBranchStore(this.bucket).retireProject(id);
		await retireThumbnails();
		await this.deepLinks.releaseProject(id).catch((error: unknown) => {
			logOperationalError('deep_links.cleanup_failed', { operation: 'releaseProject' }, error);
		});
		return written ? { project: updated, mutationId: snapshot.snapshot_id } : null;
	}

	private async retireAppPoolsForDeletion(projectId: ProjectId): Promise<void> {
		const notebooksPrefix = `projects/${projectId}/notebooks/`;
		const poolPrefix = paths.appPoolsForProject(projectId);
		const [notebooks, pools] = await Promise.all([
			listAllPrefixes(this.bucket, notebooksPrefix),
			listAllKeys(this.bucket, poolPrefix),
		]);
		const notebookIds = new Set(
			[
				...notebooks.map((key) => key.slice(notebooksPrefix.length, -1)),
				...pools.map((key) => key.slice(poolPrefix.length).replace(/\.json$/, '')),
			].filter(NotebookId.is),
		);
		const store = new AppPoolStore(this.bucket, this.metrics);
		await mapWithConcurrency([...notebookIds], BUCKET_SCAN_CONCURRENCY, (notebookId) =>
			store.retireForDeletion(projectId, notebookId),
		);
	}

	/**
	 * Hard-delete a project's entire object subtree (`projects/{id}/`), reclaiming
	 * every notebook file, version, README, and dep. Refuses unless the project is
	 * soft-deleted (`status === 'deleted'`) so a live project can never be purged by
	 * mistake. Remove the snapshot entry only after cleanup succeeds so failures
	 * remain discoverable by the GC sweep.
	 */
	async hardDeleteProject(
		id: ProjectId,
		maxDeletePages = Infinity,
		deleteSnapshot?: (snapshotId: string) => Promise<void>,
	): Promise<boolean> {
		const key = paths.project(id).meta;
		const obj = await this.bucket.get(key);
		const project = obj ? await readStored(ProjectSchema, obj, key) : null;
		if (project && project.status !== 'deleted') {
			throw new Error(
				`Refusing to hard-delete project ${id}: status is "${project.status}", expected "deleted"`,
			);
		}

		await new WorkingBranchStore(this.bucket).retireProject(id);
		await this.retireAppPoolsForDeletion(id);
		await this.deepLinks.releaseProject(id);
		await deleteByPrefix(this.bucket, paths.appClaimsForProject(id));
		await deleteByPrefix(this.bucket, paths.editorClaimsForProject(id));
		await deleteByPrefix(this.bucket, paths.versionPruneCutoffsForProject(id));
		await deleteByPrefix(this.bucket, paths.jobRunMarkersForProject(id));
		await deleteByPrefix(this.bucket, paths.jobOperationClaimsForProject(id));
		await deleteByPrefix(this.bucket, paths.jobDeletionClaimsForProject(id));

		const notebooks = await listAllPrefixes(this.bucket, `projects/${id}/notebooks/`);
		await mapWithConcurrency(notebooks, BUCKET_SCAN_CONCURRENCY, async (prefix) => {
			const notebookId = prefix.split('/').at(-2);
			if (NotebookId.is(notebookId)) await removeCompletedNotebookMove(this.bucket, id, notebookId);
			await new ResumableUploads(this.bucket, `${prefix}uploads/`).cancelAll();
		});
		await new ResumableUploads(this.bucket, paths.project(id).objectUploadsPrefix).cancelAll();
		const prefix = paths.project(id).meta.replace(/project\.json$/, '');
		for (let page = 0; ; page++) {
			const remaining = await this.bucket.list({ prefix, limit: 200 });
			if (remaining.objects.length === 0) break;
			if (page >= maxDeletePages) return false;
			if (deleteSnapshot) {
				for (const { key } of remaining.objects) {
					const [folder, nid, file, ...rest] = key.slice(prefix.length).split('/');
					if (
						folder !== 'notebooks' ||
						!NotebookId.is(nid) ||
						file !== 'fs_snapshot.json' ||
						rest.length > 0
					)
						continue;
					const snapshot = await readFsSnapshot(this.bucket, key);
					if (snapshot) await deleteSnapshot(snapshot.snapshot_id);
				}
			}
			await this.bucket.delete(remaining.objects.map((object) => object.key));
		}
		await this.catalog.mutateSnapshot(
			'project.gc',
			SYSTEM_ACTOR,
			(snap) => {
				snap.projects = snap.projects.filter((p) => p.id !== id);
				return snap;
			},
			{ project_ids: [id] },
		);
		return true;
	}

	/**
	 * Purge projects past their deletion grace period and finish interrupted deletions.
	 * Read metadata because a failed catalog write can leave the entry marked active.
	 */
	async sweepDeletedProjects(
		retentionMs: number = DEFAULT_DELETED_PROJECT_RETENTION_MS,
		deleteSnapshot?: (snapshotId: string) => Promise<void>,
	): Promise<number> {
		const snapshot = await this.catalog.getCurrentSnapshot();
		const now = Date.now();
		const stale: { key: ProjectId }[] = [];
		await forEachWithConcurrency(snapshot.projects, BUCKET_SCAN_CONCURRENCY, async (entry) => {
			try {
				const project = await this.findProject(entry.id);
				if (
					!project ||
					(project.status === 'deleted' && now - Date.parse(project.updated_at) >= retentionMs)
				)
					stale.push({ key: entry.id });
			} catch (error) {
				logOperationalError(
					'projects.cleanup_failed',
					{ operation: 'readMetadata', project_id: entry.id },
					error,
				);
			}
		});
		if (stale.length === 0) return 0;

		let purged = 0;
		const deadline = Date.now() + Millis.minutes(5);
		const cursorKey = '_system/project-purge-cursor.json';
		const cursor = await readRetentionCursor(this.bucket, cursorKey);
		let after = cursor.after;
		for (const { key } of retentionBatch(stale, cursor.after, 25)) {
			if (Date.now() >= deadline) break;
			try {
				if (await this.hardDeleteProject(key, 5, deleteSnapshot)) purged++;
			} catch (error) {
				logOperationalError(
					'projects.cleanup_failed',
					{ operation: 'purge', project_id: key },
					error,
				);
			}
			after = key;
		}
		await writeRetentionCursor(this.bucket, cursorKey, after, cursor);
		return purged;
	}
}
