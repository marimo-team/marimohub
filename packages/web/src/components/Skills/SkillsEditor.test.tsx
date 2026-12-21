import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { setupUser } from '@/test/render';
import type { Skill } from '@/lib/agentSkills';
import SkillsEditor from './SkillsEditor';

function skillFile(name: string, path = '', body = `# ${name}`) {
	const content = `---\nname: ${name}\ndescription: Guide to ${name}\n---\n${body}`;
	return Object.defineProperties(new File([content], 'SKILL.md'), {
		webkitRelativePath: { value: path },
		arrayBuffer: { value: async () => new TextEncoder().encode(content).buffer },
	});
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const choose = (...files: File[]) =>
	fireEvent.change(screen.getByLabelText(files.length > 1 ? 'Skill folder' : 'Skill file'), {
		target: { files },
	});

async function open(skills: Skill[] = []) {
	const onChange = vi.fn();
	const user = setupUser();
	render(<SkillsEditor skills={skills} onChange={onChange} />);
	await user.click(button('Import skills'));
	return { user, onChange };
}

it('keeps both selected when a rename collides and restores selection on cancel', async () => {
	const { user, onChange } = await open();
	choose(skillFile('one', 'skills/one/SKILL.md'), skillFile('two', 'skills/two/SKILL.md'));
	await screen.findByText('2 found');
	await user.click(screen.getAllByRole('button', { name: 'Rename' })[0]);
	await user.clear(screen.getByLabelText('Import as'));
	await user.type(screen.getByLabelText('Import as'), 'two');
	expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2);
	expect(button(/Import selected/)).toBeDisabled();
	await user.click(button('Cancel rename'));
	expect(button('Import selected (2)')).toBeEnabled();
	await user.click(button('Clear'));
	expect(button(/Import selected/)).toBeDisabled();
	await user.click(button('Select all'));
	await user.click(screen.getByLabelText('Import skills/two/SKILL.md'));
	await user.click(button('Import selected (1)'));
	expect(onChange).toHaveBeenCalledExactlyOnceWith([
		{ name: 'one', content: expect.stringContaining('# one') },
	]);
});

it('requires a fresh replacement decision after clearing or changing a single file', async () => {
	const { user, onChange } = await open([{ name: 'one', content: 'old' }]);
	choose(skillFile('one'));
	await screen.findByText('Conflict');
	await user.click(button('Select all'));
	expect(button(/Import selected/)).toBeDisabled();
	await user.click(button('Replace'));
	expect(button(/Import selected/)).toBeEnabled();
	await user.click(button('Clear'));
	expect(button(/Import selected/)).toBeDisabled();
	await user.click(button('Replace'));
	choose(new File(['plain'], 'README.md'));
	await screen.findByText(/No skills found/);
	expect(button(/Import selected/)).toBeDisabled();
	choose(skillFile('one'));
	await screen.findByText('Conflict');
	expect(button(/Import selected/)).toBeDisabled();
	await user.click(button('Cancel'));
	expect(onChange).not.toHaveBeenCalled();
});

it('blocks additions at capacity but allows an explicit replacement', async () => {
	const skills = Array.from({ length: 16 }, (_, i) => ({ name: `s${i}`, content: 'old' }));
	const { user, onChange } = await open(skills);
	choose(skillFile('new', 'skills/new/SKILL.md'), skillFile('s0', 'skills/s0/SKILL.md'));
	await screen.findByText(/Deselect 1 new skill/);
	await user.click(button('Replace'));
	expect(button(/Import selected/)).toBeDisabled();
	await user.click(screen.getByLabelText('Import skills/new/SKILL.md'));
	await user.click(button('Import selected (1)'));
	expect(onChange).toHaveBeenCalledExactlyOnceWith([
		{ name: 's0', content: expect.stringContaining('# s0') },
		...skills.slice(1),
	]);
});

it('selects only safe skills in a mixed folder and permits repairing invalid names', async () => {
	const { user, onChange } = await open();
	choose(
		skillFile('bad--name', 'skills/repair/SKILL.md'),
		skillFile('guide', 'skills/guide/SKILL.md'),
		skillFile('blocked', 'skills/blocked/SKILL.md', '!`date`'),
	);
	await screen.findByText(/Remove dynamic context/);
	await user.click(button('Select all'));
	expect(button('Import selected (1)')).toBeEnabled();
	expect(screen.getByLabelText('Import skills/blocked/SKILL.md')).toBeDisabled();
	const row = screen.getByText('bad--name').closest('li')!;
	await user.click(within(row).getByRole('button', { name: 'Rename' }));
	await user.clear(screen.getByLabelText('Import as'));
	await user.type(screen.getByLabelText('Import as'), 'bad-');
	expect(button(/Import selected/)).toBeDisabled();
	await user.type(screen.getByLabelText('Import as'), 'name');
	await user.click(button('Import selected (2)'));
	expect(onChange).toHaveBeenCalledExactlyOnceWith([
		{ name: 'guide', content: expect.stringContaining('# guide') },
		{ name: 'bad-name', content: expect.stringContaining('name: "bad-name"') },
	]);
});

it('previews script text as inert content and warns before import', async () => {
	const { user, onChange } = await open();
	choose(
		skillFile('report', 'report/SKILL.md'),
		skillFile('example', 'report/scripts/example.py', 'print(42)'),
	);
	await user.click(await screen.findByText('scripts/example.py'));
	expect(screen.getByText(/print\(42\)/)).toBeVisible();
	expect(screen.getByText(/stored for review only/)).toBeVisible();
	await user.click(button('Import selected (1)'));
	expect(onChange.mock.calls[0][0][0].files[0].path).toBe('scripts/example.py');
});
