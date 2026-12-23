import type { Bucket } from '../../ports/bucket';
import type { NotebookId } from '../../ids';
import { paths } from '../../paths';
import { parseStoredJobRun, readStoredJson, StoredObjectError } from '../../schema';
import type { JobRun } from '../../schema';
import { readNotebookMove } from '../content/notebookMoveRecord';

export function assertRunKey(key: string, expected: string) {
	if (key !== expected)
		throw new StoredObjectError(key, 'schema_mismatch', {
			issues: [{ path: 'run_id', code: 'storage_key_mismatch' }],
		});
}

export function runPaths(run: Pick<JobRun, 'project_id' | 'notebook_id' | 'job_id' | 'run_id'>) {
	return paths.project(run.project_id).notebook(run.notebook_id).job(run.job_id).run(run.run_id);
}

export function parseRunRecord(raw: unknown, key: string): JobRun {
	const run = parseStoredJobRun(raw, key);
	assertRunKey(key, runPaths(run).record);
	return run;
}

export async function readRunRecord(
	body: { json(): Promise<unknown> },
	key: string,
): Promise<JobRun> {
	return parseRunRecord(await readStoredJson(body, key), key);
}

export async function loadRun(bucket: Bucket, key: string): Promise<JobRun | null> {
	const object = await bucket.get(key);
	return object ? readRunRecord(object, key) : null;
}

// A move can copy bytes and indexes before run.json. Only completed receipts are stable.
export async function cleanupMoveId(bucket: Bucket, nid: NotebookId) {
	const record = await readNotebookMove(bucket, paths.notebookMove(nid));
	if (!record) return null;
	return record.move.phase === 'complete' ? record.move.id : undefined;
}
