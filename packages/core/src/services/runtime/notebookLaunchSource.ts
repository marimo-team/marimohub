import type { WorkspaceOverlay } from './sandboxFiles';
import type { Bucket } from '../../ports/bucket';
import { readSupportingManifest } from '../content/supportingFiles';
import { workspaceArtifactPaths } from '../../integrations/remoteWorkspace';
import type { VersionPaths } from '../../paths';
import type { LocalPublicationVersion } from '../../schema';

interface NotebookLaunchSource {
	entryNotebookKey: string;
	workspaceOverlay: WorkspaceOverlay | undefined;
	workspaceRemovePaths?: string[];
}

/** Dependency detection and workspace restoration must use the same source version. */
export async function resolveNotebookLaunchSource(opts: {
	bucket: Bucket;
	entryNotebook: string;
	workspacePrefix: string;
	localVersion?: VersionPaths;
	localCapture?: LocalPublicationVersion;
}): Promise<NotebookLaunchSource> {
	if (opts.localVersion) {
		const version = opts.localVersion;
		const files = await readSupportingManifest(opts.bucket, version, opts.localCapture?.supporting);
		const session = opts.localCapture?.session_snapshot;
		const sessionPath = workspaceArtifactPaths(opts.entryNotebook).session;
		return {
			entryNotebookKey: opts.localVersion.code,
			...(opts.localCapture && !session ? { workspaceRemovePaths: [sessionPath] } : {}),
			workspaceOverlay: [
				{ path: opts.entryNotebook, key: opts.localVersion.code },
				{ path: 'pyproject.toml', key: opts.localVersion.deps },
				...files.map(({ path, sha256, size_bytes }) => ({
					path,
					key: version.workspaceFile(path),
					sha256,
					size: size_bytes,
				})),
				...(session
					? [
							{
								path: sessionPath,
								key: session.capture_id
									? opts.localVersion.capture(session.capture_id).session
									: opts.localVersion.session,
							},
						]
					: []),
			],
		};
	}
	return {
		entryNotebookKey: opts.workspacePrefix + opts.entryNotebook,
		workspaceOverlay: undefined,
	};
}
