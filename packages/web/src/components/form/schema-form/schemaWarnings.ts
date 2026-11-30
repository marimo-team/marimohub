import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020';
import { configurationSchemas, models } from './configurationSchemas';
import type { ConfigurationSchema } from './configurationSchemas';

const options = { strict: false, allErrors: true, validateFormats: false };
const validators = {
	opencode: new Ajv2020(options)
		.addSchema(models)
		.compile({ ...configurationSchemas.opencode, additionalProperties: false }),
	'claude-settings': new Ajv(options).compile({
		...configurationSchemas['claude-settings'],
		additionalProperties: false,
	}),
};

export function schemaWarnings(schema: ConfigurationSchema, value: unknown): string[] {
	const validate = validators[schema];
	if (validate(value)) return [];
	return [
		...new Set(
			(validate.errors ?? []).map((error) => {
				const path = error.instancePath || 'Configuration';
				if (error.keyword === 'additionalProperties')
					return `${path}: unknown field "${String(error.params.additionalProperty)}". It may be supported by a newer version.`;
				return `${path}: ${error.message ?? 'does not match the schema'}.`;
			}),
		),
	].slice(0, 10);
}
