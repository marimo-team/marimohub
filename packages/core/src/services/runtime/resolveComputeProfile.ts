import type { ComputeResources } from '../../ports/sandbox';
import type { ComputeResourceRecord, NotebookMeta } from '../../schema';

export interface ComputeProfileConfig {
	/** Name of the default compute profile. */
	computeProfile?: string;
	appComputeProfiles?: { name: string; resources: ComputeResources }[];
	/** Ordered profiles available to provisioning; the first is the default. */
	computeProfiles?: { name: string; resources: ComputeResources }[];
	/** Resources from the deployment's default compute profile. */
	resources?: ComputeResources;
}

export interface ResolvedComputeProfile {
	name: string | undefined;
	resources: ComputeResources;
}

/**
 * The stored profile name a session mode starts from. Apps inherit the editing
 * choice only while both modes share one list; a separate app list has its own
 * names, so an editing name would never match it.
 */
export function storedComputeProfile(
	meta: Pick<NotebookMeta, 'compute_profile' | 'app_compute_profile'>,
	config: Pick<ComputeProfileConfig, 'appComputeProfiles'>,
	mode: 'edit' | 'app',
): string | undefined {
	if (mode === 'edit') return meta.compute_profile;
	return (
		meta.app_compute_profile ??
		(config.appComputeProfiles === undefined ? meta.compute_profile : undefined)
	);
}

/**
 * The profile a sandbox provisions with: the notebook's stored choice when
 * editors may override and it is still configured, else the deployment default.
 * Session modes may select different defaults; jobs keep the deployment default.
 * Removed profiles fall back (and report it) rather than failing the launch.
 */
export function resolveComputeProfile(
	config: ComputeProfileConfig,
	storedName: string | undefined,
	allowOverride: boolean,
	onFallback: (message: string) => void,
	mode?: 'edit' | 'app',
): ResolvedComputeProfile {
	const profiles =
		(mode === 'app' ? config.appComputeProfiles : undefined) ?? config.computeProfiles;
	const fallback = profiles?.[0] ?? {
		name: config.computeProfile,
		resources: config.resources ?? {},
	};
	if (!allowOverride || storedName === undefined) return fallback;
	const selected = profiles?.find((profile) => profile.name === storedName);
	if (selected) return selected;
	onFallback(
		`Compute profile "${storedName}" is no longer configured; using default "${fallback.name ?? 'adapter default'}"`,
	);
	return fallback;
}

/** The persisted shape of a sandbox's resources (session and run records). */
export function toComputeResourceRecord(
	resources: ComputeResources | undefined,
): ComputeResourceRecord | undefined {
	if (!resources) return undefined;
	return {
		cpu: resources.cpu,
		memory_bytes: resources.memoryBytes,
		gpu: resources.gpu,
	};
}
