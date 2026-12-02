import { KubeConfig } from '@kubernetes/client-node';
import { NotebookId, ProjectId, SandboxId } from '@marimo-hub/core/ids';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createK8sClient, podManifest } from './client';
import { validatePodTemplate } from './podTemplate';
import {
	COMPUTE_PROFILE_ANNOTATION,
	NOTEBOOK_TITLE_ANNOTATION,
	SANDBOX_ID_ANNOTATION,
} from './shared';
import type { EnsureSandboxOptions } from './shared';

const legacyTitle = 'marimohub.io/notebook-title';
const legacySandboxId = 'marimohub.io/sandbox-id';

const options: EnsureSandboxOptions = {
	name: 'mh-annotations',
	namespace: 'kernels',
	sandboxId: SandboxId.parse('sb-aaaaaaaaaaaaaaaa'),
	image: 'runtime:v1',
	ports: [{ port: 2718, host: '' }],
};

const notebook = {
	projectId: ProjectId.parse('proj-aaaaaaaaaaaaaaaa'),
	notebookId: NotebookId.parse('nb-aaaaaaaaaaaaaaaa'),
	title: '',
};

const sandboxAnnotations = {
	[SANDBOX_ID_ANNOTATION]: options.sandboxId,
	[legacySandboxId]: options.sandboxId,
};

function templateAtMergedLimit(character: string, extraBytes = 0) {
	const fixed = {
		'example.com/owner': 'data',
		...sandboxAnnotations,
	};
	const paddingKey = 'example.com/padding';
	const remainingBytes =
		256 * 1024 -
		Object.entries(fixed).reduce(
			(total, [key, value]) => total + Buffer.byteLength(key) + Buffer.byteLength(value),
			0,
		) -
		Buffer.byteLength(paddingKey) +
		extraBytes;
	const width = Buffer.byteLength(character);
	return {
		metadata: {
			annotations: {
				'example.com/owner': fixed['example.com/owner'],
				[paddingKey]:
					character.repeat(Math.floor(remainingBytes / width)) + 'a'.repeat(remainingBytes % width),
			},
		},
	};
}

describe('merged Pod annotation size', () => {
	afterEach(() => vi.restoreAllMocks());

	it.each([0, 1])('adds the second title only if it fits (overflow: %i bytes)', (overflow) => {
		const title = '📚';
		const bytes = Buffer.byteLength(legacyTitle + title + NOTEBOOK_TITLE_ANNOTATION + title);
		const podTemplate = templateAtMergedLimit('é', overflow - bytes);
		const annotations = podManifest({ ...options, podTemplate, notebook: { ...notebook, title } })
			.metadata?.annotations;
		expect(annotations?.[legacyTitle]).toBe(title);
		expect(annotations?.[NOTEBOOK_TITLE_ANNOTATION]).toBe(overflow === 0 ? title : undefined);
	});

	it.each(['', 'a', 'é', '😀'])('retains title %j exactly at the merged byte limit', (title) => {
		const podTemplate = templateAtMergedLimit(
			'a',
			-Buffer.byteLength(legacyTitle) - Buffer.byteLength(title),
		);
		expect(
			podManifest({ ...options, podTemplate, notebook: { ...notebook, title } }).metadata
				?.annotations,
		).toEqual({
			...podTemplate.metadata.annotations,
			...sandboxAnnotations,
			[legacyTitle]: title,
		});
	});

	it.each(['', 'a', 'é', '😀'])(
		'omits title %j when it exceeds the budget by one byte',
		(title) => {
			const podTemplate = templateAtMergedLimit(
				'a',
				1 - Buffer.byteLength(legacyTitle) - Buffer.byteLength(title),
			);
			const metadata = podManifest({
				...options,
				podTemplate,
				notebook: { ...notebook, title },
			}).metadata;
			expect(metadata?.annotations).toEqual({
				...podTemplate.metadata.annotations,
				...sandboxAnnotations,
			});
			expect(metadata?.labels).toMatchObject({
				'marimohub.io/project-id': notebook.projectId,
				'marimohub.io/notebook-id': notebook.notebookId,
			});
		},
	);

	it('omits an oversized Unicode title without a template', () => {
		expect(
			podManifest({ ...options, notebook: { ...notebook, title: '😀'.repeat(70_000) } }).metadata
				?.annotations,
		).toEqual(sandboxAnnotations);
	});

	it.each(['a', 'é', '😀'])('accepts exactly 256 KiB including identity with %s values', (char) => {
		const podTemplate = templateAtMergedLimit(char);
		expect(podManifest({ ...options, podTemplate }).metadata?.annotations).toEqual({
			...podTemplate.metadata.annotations,
			...sandboxAnnotations,
		});
	});

	it.each(['a', 'é', '😀'])('rejects one byte above the merged limit with %s values', (char) => {
		const podTemplate = templateAtMergedLimit(char, 1);
		expect(() => validatePodTemplate(podTemplate)).not.toThrow();
		expect(() => podManifest({ ...options, podTemplate })).toThrow(
			'annotations exceed the Kubernetes 256 KiB limit',
		);
	});

	it('rejects overflow before loading Kubernetes credentials or initializing API clients', async () => {
		const failCredentialLoad = () => {
			throw new Error('Tests must not load Kubernetes credentials');
		};
		const loadFromCluster = vi
			.spyOn(KubeConfig.prototype, 'loadFromCluster')
			.mockImplementation(failCredentialLoad);
		const loadFromDefault = vi
			.spyOn(KubeConfig.prototype, 'loadFromDefault')
			.mockImplementation(failCredentialLoad);
		const makeApiClient = vi.spyOn(KubeConfig.prototype, 'makeApiClient');
		const client = createK8sClient({ namespace: options.namespace });
		await expect(
			client.ensure({ ...options, podTemplate: templateAtMergedLimit('a', 1) }),
		).rejects.toThrow('annotations exceed the Kubernetes 256 KiB limit');
		expect(loadFromCluster).not.toHaveBeenCalled();
		expect(loadFromDefault).not.toHaveBeenCalled();
		expect(makeApiClient).not.toHaveBeenCalled();
	});
});

describe('compute profile annotation', () => {
	it('records the compute profile on the Pod', () => {
		expect(podManifest({ ...options, computeProfile: 'app-large' }).metadata?.annotations).toEqual({
			...sandboxAnnotations,
			[COMPUTE_PROFILE_ANNOTATION]: 'app-large',
		});
	});

	it.each([0, 1])('prefers the profile if it fits (overflow: %i bytes)', (overflow) => {
		const computeProfile = 'app-large';
		const podTemplate = templateAtMergedLimit(
			'é',
			overflow - Buffer.byteLength(COMPUTE_PROFILE_ANNOTATION + computeProfile),
		);
		const annotations = podManifest({ ...options, podTemplate, computeProfile, notebook }).metadata
			?.annotations;
		expect(annotations).toEqual({
			...podTemplate.metadata.annotations,
			...sandboxAnnotations,
			...(overflow === 0
				? { [COMPUTE_PROFILE_ANNOTATION]: computeProfile }
				: { [legacyTitle]: notebook.title }),
		});
	});

	it('omits the annotation without a compute profile', () => {
		expect(podManifest(options).metadata?.annotations).not.toHaveProperty(
			COMPUTE_PROFILE_ANNOTATION,
		);
	});
});
