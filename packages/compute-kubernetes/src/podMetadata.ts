import { remainingAnnotationBytes } from '@marimo-hub/compute-commons';
import type { V1ObjectMeta } from '@kubernetes/client-node';
import type { EnsureSandboxOptions } from './shared';

export const MANAGED_BY_VALUE = 'marimohub';

const labelKeys = {
	managedBy: ['app.kubernetes.io/managed-by'],
	sandboxName: ['hub.marimo.io/sandbox-name', 'marimohub.io/sandbox-name'],
	projectId: ['hub.marimo.io/project-id', 'marimohub.io/project-id'],
	notebookId: ['hub.marimo.io/notebook-id', 'marimohub.io/notebook-id'],
} as const;

const annotationKeys = {
	sandboxId: ['hub.marimo.io/sandbox-id', 'marimohub.io/sandbox-id'],
	notebookTitle: ['hub.marimo.io/notebook-title', 'marimohub.io/notebook-title'],
	computeProfile: ['hub.marimo.io/compute-profile'],
} as const;

export const [MANAGED_BY_LABEL] = labelKeys.managedBy;
export const [SANDBOX_NAME_LABEL, legacySandboxName] = labelKeys.sandboxName;
export const [PROJECT_ID_LABEL] = labelKeys.projectId;
export const [NOTEBOOK_ID_LABEL] = labelKeys.notebookId;
export const [SANDBOX_ID_ANNOTATION, legacySandboxId] = annotationKeys.sandboxId;
export const [NOTEBOOK_TITLE_ANNOTATION, legacyNotebookTitle] = annotationKeys.notebookTitle;
export const [COMPUTE_PROFILE_ANNOTATION] = annotationKeys.computeProfile;

export const reservedPodLabels = Object.values(labelKeys).flat();
export const reservedPodAnnotations = Object.values(annotationKeys).flat();

function labelOf(name: keyof typeof labelKeys, value: string): Record<string, string> {
	return Object.fromEntries(labelKeys[name].map((key) => [key, value]));
}

export function managedMetadata(options: EnsureSandboxOptions, labels = options.extraLabels) {
	return {
		name: options.name,
		namespace: options.namespace,
		labels: { ...labels, [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
	};
}

export function sandboxSelector(name: string): Record<string, string> {
	// Services must also match Pods created by older replicas.
	return { [legacySandboxName]: name };
}

export function podSandboxId(metadata?: V1ObjectMeta): string | undefined {
	const current = metadata?.annotations?.[SANDBOX_ID_ANNOTATION];
	const legacy = metadata?.annotations?.[legacySandboxId];
	if (current !== undefined && legacy !== undefined && current !== legacy) return undefined;
	return current ?? legacy;
}

export function podMetadata(o: EnsureSandboxOptions, template?: V1ObjectMeta): V1ObjectMeta {
	const labels = { ...template?.labels, ...o.extraLabels };
	for (const key of reservedPodLabels) delete labels[key];

	const annotations: Record<string, string> = {
		...template?.annotations,
		[SANDBOX_ID_ANNOTATION]: o.sandboxId,
		[legacySandboxId]: o.sandboxId,
	};
	let remaining = remainingAnnotationBytes(Object.entries(annotations));
	function addIfFits(key: string, value: string) {
		const bytes = Buffer.byteLength(key) + Buffer.byteLength(value);
		if (bytes <= remaining) {
			annotations[key] = value;
			remaining -= bytes;
		}
	}
	if (o.computeProfile) addIfFits(COMPUTE_PROFILE_ANNOTATION, o.computeProfile);
	if (o.notebook) {
		addIfFits(legacyNotebookTitle, o.notebook.title);
		addIfFits(NOTEBOOK_TITLE_ANNOTATION, o.notebook.title);
		Object.assign(
			labels,
			labelOf('projectId', o.notebook.projectId),
			labelOf('notebookId', o.notebook.notebookId),
		);
	}
	return {
		...managedMetadata(o, { ...labels, ...labelOf('sandboxName', o.name) }),
		annotations,
	};
}
