import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { readDeploymentSkills } from './deploymentSkills';

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'deployment-skills-'));
	return () => rm(root, { recursive: true, force: true });
});

it('indexes a complete skill set, skipping reference trees and directory symlinks', async () => {
	const content = '---\ndescription: Find anomalies\n---\nSee references.';
	for (let i = 0; i < 25; i++) {
		const path = join(root, 'anomalies', `skill-${i}`);
		await mkdir(join(path, 'references'), { recursive: true });
		await writeFile(join(path, 'SKILL.md'), content);
		await writeFile(join(path, 'references', 'SKILL.md'), 'example');
	}
	await symlink(root, join(root, 'cycle'));
	const skills = await readDeploymentSkills(root);
	expect(skills).toHaveLength(25);
	expect(skills[0]).toEqual({
		name: 'skill-0',
		directory: join(root, 'anomalies', 'skill-0'),
		content,
		description: 'Find anomalies',
	});
	await mkdir(join(root, 'skill-0'));
	await writeFile(join(root, 'skill-0', 'SKILL.md'), content);
	await expect(readDeploymentSkills(root)).rejects.toThrow('Duplicate agent skill "skill-0"');
});

it('distinguishes an empty tree from a missing or relative root', async () => {
	await expect(readDeploymentSkills(root)).resolves.toEqual([]);
	await expect(readDeploymentSkills(join(root, 'missing'))).rejects.toMatchObject({
		code: 'ENOENT',
	});
	await expect(readDeploymentSkills('skills')).rejects.toThrow('requires an absolute path');
});

it('enforces the manifest limit in UTF-8 bytes', async () => {
	const directory = join(root, 'a'.repeat(64));
	await mkdir(directory);
	const path = join(directory, 'SKILL.md');
	const content = '😀'.repeat(16 * 1024);
	await writeFile(path, content);
	expect(await readDeploymentSkills(root)).toMatchObject([{ content, directory }]);
	await writeFile(path, `${content}x`);
	await expect(readDeploymentSkills(root)).rejects.toThrow('exceeds 65536 bytes');
});

it.each(['Uppercase', 'a'.repeat(65)])('rejects invalid skill name %s', async (name) => {
	const directory = join(root, name);
	await mkdir(directory);
	await writeFile(join(directory, 'SKILL.md'), 'instructions');
	await expect(readDeploymentSkills(root)).rejects.toThrow('Invalid deployment skill');
});

it('rejects a symlinked manifest', async () => {
	const directory = join(root, 'sample');
	await mkdir(directory);
	await writeFile(join(root, 'other.md'), 'other instructions');
	await symlink(join(root, 'other.md'), join(directory, 'SKILL.md'));
	await expect(readDeploymentSkills(root)).rejects.toThrow('Invalid deployment skill');
});
