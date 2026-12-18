import { z } from 'zod';
import type { NotebookId, ProjectId } from '../../ids';
import type { Bucket } from '../../ports/bucket';
import { ConflictError, MoveInProgressError } from '../../errors';
import { paths } from '../../paths';
import {
	FsSnapshotSchema,
	NotebookIdSchema,
	NotebookMetaSchema,
	ProjectIdSchema,
	SourceSchema,
	UserIdSchema,
	readStored,
} from '../../schema';
import { iterateBucketPages } from '../catalog/storage';

/** How long one executor may run a move without renewing; a retry takes over after expiry. */
export const NOTEBOOK_MOVE_LEASE_MS = 60_000;

export const CancelledNotebookMoveSchema = z.object({ move_id: z.string() });

export const NotebookMoveSchema = z.object({
	schema_version: z.literal(1),
	/** Attempt identifier; also stamped into the source metadata as `move_id`. */
	id: z.string(),
	notebook_id: NotebookIdSchema,
	source: ProjectIdSchema,
	destination: ProjectIdSchema,
	actor: UserIdSchema,
	/** The notebook's `updated_at` once moved. */
	updated_at: z.string(),
	phase: z.enum(['preparing', 'copying', 'cancelling', 'releasing', 'published', 'complete']),
	cleanup: z.enum(['destination', 'cancellation', 'source', 'release']).optional(),
	lease: z.object({ executor: z.string(), expires_at: z.number() }).nullable(),
	/** Hidden preview runtime notebooks that travel with the parent. */
	runtimes: z.array(NotebookIdSchema),
	snapshots: z.array(FsSnapshotSchema),
	/** Source metadata captured before fencing; the published entry derives from it. */
	meta: NotebookMetaSchema,
	source_record: SourceSchema,
});
export type NotebookMove = z.infer<typeof NotebookMoveSchema>;

// A move keeps the source metadata but drops placement authorized by the old project's managers.
export function destinationNotebookMeta<T extends Record<string, unknown>>(
	source: T,
	destination: ProjectId,
	updatedAt: string,
	generation?: string,
) {
	const {
		move_id: _move,
		workspace_generation: _generation,
		scheduling_metadata: _scheduling,
		...meta
	} = source;
	return {
		...meta,
		project_id: destination,
		updated_at: updatedAt,
		...(generation && { workspace_generation: generation }),
	};
}

/** Writers that read `meta.json` before a move fenced it must stop at the stamp, not overwrite it. */
export function assertNotMoving(meta: { move_id?: string | undefined }, notebookId: string): void {
	if (meta.move_id) throw new MoveInProgressError(`Notebook ${notebookId} is being moved`);
}

export async function readNotebookMove(bucket: Bucket, key: string) {
	const object = await bucket.get(key);
	if (!object) return null;
	return { etag: object.etag, move: await readStored(NotebookMoveSchema, object, key) };
}

export async function removeCompletedNotebookMove(
	bucket: Bucket,
	projectId: ProjectId,
	notebookId: NotebookId,
) {
	const key = paths.notebookMove(notebookId);
	const record = await readNotebookMove(bucket, key);
	// A pending move still belongs to its executor, even after publication.
	if (record?.move.phase === 'complete' && record.move.destination === projectId)
		await bucket.delete(key);
}

/** Catalog recovery rebuilds project indexes and must not race an unpublished move. */
export async function assertNoPendingNotebookMoves(bucket: Bucket): Promise<void> {
	for await (const page of iterateBucketPages(bucket, { prefix: paths.notebookMoves })) {
		for (const object of page.objects) {
			const stored = await readNotebookMove(bucket, object.key);
			if (stored && stored.move.phase !== 'complete')
				throw new ConflictError(
					'Complete or cancel pending notebook moves before catalog recovery',
				);
		}
	}
}
