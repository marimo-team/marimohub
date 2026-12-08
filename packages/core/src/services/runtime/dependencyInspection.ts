import { decodeUtf8PreservingBom } from '../../text';
import { isRecord } from '../../internal/validation';
import { parse } from 'smol-toml';
import type { DependencyInspection } from '../../ports/sourceControl';

function table(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {};
}

export function inspectDependencyFile(
	path: string,
	kind: 'project' | 'entry',
	content: string | Uint8Array,
): DependencyInspection {
	const invalid: DependencyInspection = { path, status: 'invalid', warnings: [] };
	try {
		let metadata =
			typeof content === 'string' ? content : decodeUtf8PreservingBom(content, { fatal: true });
		if (kind === 'entry') {
			const lines = metadata.split(/\r?\n/);
			const start = lines.indexOf('# /// script');
			if (start === -1) return { path, status: 'no_metadata', warnings: [] };
			// uv uses the last delimiter in the contiguous metadata comments.
			let end = -1;
			for (let i = start + 1; i < lines.length; i++) {
				const line = lines[i];
				if (line !== '#' && !line.startsWith('# ')) break;
				if (line === '# ///') end = i;
			}
			if (end < 0 || lines.includes('# /// script', end + 1)) return invalid;
			const block = lines.slice(start + 1, end);
			metadata = block.map((line) => line.slice(2)).join('\n');
		}
		if (metadata.startsWith('\uFEFF')) return invalid;
		const manifest = parse(metadata);
		const layer = kind === 'project' ? (manifest.project ?? {}) : manifest;
		if (!isRecord(layer) || layer instanceof Date) return invalid;
		const dependencies = layer.dependencies ?? [];
		if (
			!Array.isArray(dependencies) ||
			!dependencies.every((dependency): dependency is string => typeof dependency === 'string')
		)
			return invalid;
		const uv = table(table(manifest.tool).uv);
		// uv resolves all project groups together when it creates the lockfile.
		const grouped =
			kind === 'project'
				? [...Object.values(table(manifest['dependency-groups'])), uv['dev-dependencies']].flat()
				: [];
		const git =
			[...dependencies, ...grouped].some(
				(requirement) =>
					typeof requirement === 'string' && /\bgit\+(?:https?|ssh|git):/i.test(requirement),
			) ||
			Object.values(table(uv.sources))
				.flat()
				.some((source) => typeof table(source).git === 'string');
		return {
			path,
			status: 'inspected',
			dependency_count: dependencies.length,
			warnings: git
				? [
						'Git dependencies require network access. Private repositories also require credentials inside the sandbox.',
					]
				: [],
		};
	} catch {
		return invalid;
	}
}
