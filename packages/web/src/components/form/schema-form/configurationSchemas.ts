import opencode from './schemas/opencode.json';
import claude from './schemas/claude-settings.json';

export const configurationSchemas = { opencode, 'claude-settings': claude };
export type ConfigurationSchema = keyof typeof configurationSchemas;

export const configurationExamples: Record<
	ConfigurationSchema,
	{ label: string; value: object }[]
> = {
	opencode: [
		{ label: 'Manual sharing', value: { share: 'manual', update: 'notify' } },
		{ label: 'Disable sharing', value: { share: 'disabled' } },
	],
	'claude-settings': [
		{
			label: 'Read tool permissions',
			value: { permissions: { allow: ['Read', 'Glob', 'Grep'], deny: ['Bash', 'Write', 'Edit'] } },
		},
		{ label: 'English responses', value: { language: 'english' } },
	],
};
