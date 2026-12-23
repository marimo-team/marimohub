import type { Job, JobRun, ProjectRole } from '@/types';
import { isTerminalRun } from './jobs';
import { canEditProject } from './roles';

type Role = ProjectRole | null;

export function jobAccessRole(role: Role) {
	return canEditProject(role) ? 'editor' : role;
}

// Catalog grants are scoped to the current role. Notebook responses can still
// carry editor actions after a demotion, even when consumers may run the job.
function currentActions<T extends { manage: boolean }>(
	actions: T | undefined,
	scope: Role | 'catalog',
) {
	return scope !== 'catalog' && !canEditProject(scope) && actions?.manage ? undefined : actions;
}

export function jobPermissions(job: Job | undefined, scope: Role | 'catalog') {
	const actions = currentActions(job?.actions, scope);
	return { manage: actions?.manage === true, trigger: actions?.trigger === true };
}

export function canRerun(run: JobRun | undefined, role: Role) {
	return !!run && isTerminalRun(run) && currentActions(run.actions, role)?.trigger === true;
}

export function canInspectRun(run: JobRun, role: Role, userId?: string) {
	return canEditProject(role) || (!!userId && run.triggered_by === userId);
}

export function runPermissions(run: JobRun, role: Role, userId?: string) {
	const inspect = canInspectRun(run, role, userId);
	const terminal = isTerminalRun(run);
	return {
		inspect,
		stop: currentActions(run.actions, role)?.stop === true,
		output:
			inspect &&
			(terminal
				? run.actions?.inspect_output === true
				: run.status === 'running' && run.live === true && run.actions?.follow === true),
		logs: terminal && canEditProject(role) && run.actions?.read_logs === true,
	};
}
