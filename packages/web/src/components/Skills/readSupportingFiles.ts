import {
	MAX_SKILL_FILES,
	MAX_SUPPORT_BYTES,
	MAX_SUPPORT_FILE_BYTES,
	safeSupportPath,
	skillFiles,
	toBase64,
} from '@marimo-hub/core/skill-bundle';
import type { SkillFile } from '@marimo-hub/core/skill-bundle';

export async function readSupportingFiles(
	manifest: string,
	selection: Map<string, File>,
	reserve: (bytes: number) => void,
): Promise<{ files?: SkillFile[]; error?: string }> {
	const root = manifest.slice(0, -'SKILL.md'.length);
	if (!root) return {};
	const entries = [];
	let total = 0;
	for (const [fullPath, file] of selection) {
		if (!fullPath.startsWith(root)) continue;
		const path = fullPath.slice(root.length);
		if (!/^(references|assets|scripts)\//.test(path)) continue;
		if (!safeSupportPath(path)) return { error: `Unsafe supporting file path: ${path}` };
		if (entries.length >= MAX_SKILL_FILES)
			return { error: 'Choose up to 32 supporting files per skill.' };
		total += file.size;
		if (total > MAX_SUPPORT_BYTES || file.size > MAX_SUPPORT_FILE_BYTES)
			return { error: 'Supporting files exceed 256 KiB per file or 512 KiB per skill.' };
		entries.push({ path, file });
	}
	if (entries.length === 0) return {};
	reserve(total);
	const files = [];
	for (const { path, file } of entries.sort((a, b) => a.path.localeCompare(b.path))) {
		try {
			files.push({ path, base64: toBase64(new Uint8Array(await file.arrayBuffer())) });
		} catch {
			return { error: `Could not read ${path}.` };
		}
	}
	const result = skillFiles.safeParse(files);
	if (!result.success) {
		const {
			path: [index],
			message,
		} = result.error.issues[0];
		return { error: typeof index === 'number' ? `${files[index].path} — ${message}` : message };
	}
	return { files };
}
