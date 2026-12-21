import { z } from 'zod';
import { sha256Hex } from '../../internal/sha256';

export const WorkspaceManifestSchema = z.array(
	z.object({
		path: z.string(),
		size_bytes: z.number().int().nonnegative(),
		sha256: z.string().regex(/^[0-9a-f]{64}$/),
	}),
);

export type WorkspaceManifestEntry = z.infer<typeof WorkspaceManifestSchema>[number];

export async function workspaceManifest(files: ReadonlyMap<string, Uint8Array>) {
	return Promise.all(
		[...files].map(async ([path, bytes]) => ({
			path,
			size_bytes: bytes.byteLength,
			sha256: await sha256Hex(bytes),
		})),
	);
}
