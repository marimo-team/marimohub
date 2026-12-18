import { expect, it, vi } from 'vitest';
import { FargateCompute } from '@marimo-hub/compute-fargate';
import { createSandboxId, SessionRetirer } from '@marimo-hub/core';
import { ACTOR, setupTestEnv } from '@marimo-hub/core/testing';

it('finishes a recorded stop only after ECS confirms the task is gone', async () => {
	const env = await setupTestEnv();
	const { sessions } = env;
	const project = await env.projects.createProject({ name: 'Stops', description: '' }, ACTOR);
	const notebook = await env.notebooks.createNotebook(
		project.id,
		{ title: 'N', description: '', code: '# durable' },
		ACTOR,
	);
	const session = await sessions.createSession({
		project_id: project.id,
		notebook_id: notebook.id,
		user_id: ACTOR,
		sandbox_id: createSandboxId(),
	});
	await sessions.claimEditor(project.id, notebook.id, session.session_id, 'shared');
	const attempt = await sessions.requestStop(project.id, session.session_id);
	const lease = crypto.randomUUID();
	await sessions.claimStop(attempt, lease);
	const recorded = await sessions.updateStop(attempt, lease, {
		outcome: 'stopping',
		runtime_state: 'stopped',
		runtime_token: crypto.randomUUID(),
		runtime_directory: '/checkpoint',
	});
	await sessions.releaseStopLease(recorded, lease);

	const client = {
		listTasks: vi
			.fn()
			.mockRejectedValueOnce(new Error('ECS unavailable'))
			.mockResolvedValue({ taskArns: [] }),
		describeTasks: vi.fn(),
		runTask: vi.fn(),
		stopTask: vi.fn(),
		describeCluster: vi.fn(),
		describeTaskDefinition: vi.fn(),
	};
	const compute = new FargateCompute({
		cluster: 'marimo',
		taskDefinition: 'kernel:1',
		subnets: ['subnet-a'],
		securityGroups: ['sg-hub'],
		owner: 'deployment-a',
		agentSecret: 'a'.repeat(32),
		client,
	});
	const retirer = new SessionRetirer({ ...env, compute, persistWorkspace: 'source' });
	const pending = await retirer.stop(recorded);
	expect(pending.stop).toMatchObject({
		outcome: 'stopping',
		runtime_token: recorded.stop!.runtime_token,
	});
	expect(pending.sandbox_reclaimed_at).toBeUndefined();
	expect(await sessions.ownsEditorClaim(pending)).toBe(true);

	const stopped = await retirer.stop(pending);
	expect(stopped.stop?.outcome).toBe('stopped');
	expect(stopped.sandbox_reclaimed_at).toBeDefined();
	expect(await sessions.ownsEditorClaim(stopped)).toBe(false);
	expect(await sessions.countActiveForUser(ACTOR)).toBe(0);
	expect(client.listTasks).toHaveBeenCalledTimes(2);
	expect(client.runTask).not.toHaveBeenCalled();
	expect(client.stopTask).not.toHaveBeenCalled();
});
