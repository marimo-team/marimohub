import { z } from 'zod';
import { exceedsSupportLimit, MAX_SKILLS, MAX_SKILL_FILES, skillFiles } from './skillBundle';
import { canonicalJson } from '../../internal/canonicalJson';
import { sha256Hex } from '../../internal/sha256';
import { ValidationError } from '../../errors';
import { isRecord } from '../../internal/validation';
import type {
	IntegrationComparison,
	IntegrationSecretSources,
	RestoreCredentials,
} from '../../ports/integrations';
import type { IntegrationRecord } from '../../schema';
import { agentContext, agentContextConfig } from './kinds/agentContext';
import type { IntegrationDefinition } from './sdk';
import {
	expandPath,
	isStoredSecret,
	findStraySecretBoxes,
	getAt,
	isReferenceSecret,
	parseStoredWithPlaceholders,
	REDACTED_SECRET,
	setAt,
} from './secretFields';
import type { SecretPath } from './secretFields';

// Mask locators before a migration can copy or stringify them into public fields.
export function maskHistoricalSecrets(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(maskHistoricalSecrets);
	if (!isRecord(value)) return value;
	if ('$secret' in value) {
		if (!isStoredSecret(value)) throw new ValidationError('Invalid historical secret.');
		return { $secret: { kind: 'reference', backend: 'redacted', locator: 'redacted' } };
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, child]) => [key, maskHistoricalSecrets(child)]),
	);
}

function removeField(config: Record<string, unknown>, path: (string | number)[]) {
	const parent = getAt(config, path.slice(0, -1));
	if (isRecord(parent)) delete parent[String(path.at(-1))];
}

function canClear(
	def: IntegrationDefinition,
	config: Record<string, unknown>,
	path: (string | number)[],
) {
	// Omitting the service account selects Google Application Default Credentials.
	if (def.kind === 'iceberg_rest' && path.join('.') === 'auth.credentials_json') return false;
	const candidate = structuredClone(config);
	removeField(candidate, path);
	const parsed = def.configSchema.safeParse(candidate);
	if (!parsed.success) return false;
	try {
		def.validate?.(parsed.data);
		return true;
	} catch (error) {
		if (error instanceof ValidationError) return false;
		throw error;
	}
}

function snapshot(
	def: IntegrationDefinition,
	paths: SecretPath[],
	stored: Record<string, unknown>,
) {
	if (findStraySecretBoxes(stored, paths).length > 0)
		throw new ValidationError('Unexpected secret.');
	const config = parseStoredWithPlaceholders({ schema: def.configSchema, paths, stored });
	if (!isRecord(config)) throw new ValidationError('Invalid revision.');
	def.validate?.(config);
	const fields = paths.flatMap((path) =>
		expandPath(config, path).map((concrete) => {
			// Row credentials are required. Revalidating the list per row would be quadratic.
			const optional = !path.includes('*') && canClear(def, config, concrete);
			const key = concrete
				.map((segment, index) => {
					if (typeof segment !== 'number') return index === 0 ? segment : `.${segment}`;
					const row = getAt(config, concrete.slice(0, index + 1));
					return isRecord(row) && typeof row.name === 'string' ? `[${row.name}]` : `[${segment}]`;
				})
				.join('');
			return { concrete, key, optional };
		}),
	);
	for (const { concrete } of fields) setAt(config, concrete, null);
	if (
		new Set(fields.map((field) => field.key)).size !== fields.length ||
		findStraySecretBoxes(config, []).length > 0
	)
		throw new ValidationError('Ambiguous credential paths.');
	return { config, fields };
}

// A matching path alone could send a live token to an old endpoint. Only ignore
// settings known not to identify the destination, principal or transport.
function credentialContext(kind: string, config: Record<string, unknown>) {
	if (kind === 'custom_env') return canonicalJson(config.vars);
	const context = { ...config };
	delete context.ambient_env;
	if (kind === 'postgres' || kind === 'mysql') delete context.database;
	return JSON.stringify(context);
}

// These methods can send credentials without a stored secret field to replace.
const indirectMethods = new Set([
	'ambient',
	'profile',
	'role',
	'sigv4',
	'google',
	'entra',
	'kerberos',
	'gssapi',
	'oauth2',
	'oauth2_device_code',
]);
function usesIndirectMethod(auth: unknown) {
	return isRecord(auth) && typeof auth.method === 'string' && indirectMethods.has(auth.method);
}

function usesRuntimeCredentials(kind: string, config: Record<string, unknown>): boolean {
	if (kind === 'mcp_server') return config.send_user_identity === true;
	if (usesIndirectMethod(config.auth)) return true;
	if (!kind.startsWith('iceberg_')) return false;
	if (kind === 'iceberg_hive' && isRecord(config.kerberos) && config.kerberos.enabled === true)
		return true;
	if (usesIndirectMethod(config.credentials) || usesIndirectMethod(config.unified_credentials))
		return true;
	const { storage } = config;
	if (!isRecord(storage)) return false;
	switch (storage.scheme) {
		case 'hdfs':
			return typeof storage.kerberos_ticket === 'string';
		case 's3':
			return typeof storage.role_arn === 'string' || usesIndirectMethod(storage.credentials);
		default:
			return usesIndirectMethod(storage.auth);
	}
}

// A list only needs stable identities. Comparison still validates the complete
// config, including YAML and decoded file contents, before exposing a bundle.
const indexSkills = z
	.array(
		z.strictObject({
			...agentContextConfig.shape.skills.unwrap().element.shape,
			files: z.array(skillFiles.element).min(1).max(MAX_SKILL_FILES).optional(),
		}),
	)
	.max(MAX_SKILLS);

export async function skillIndex(skills: unknown) {
	if (skills === undefined) return [];
	const parsed = indexSkills.safeParse(skills);
	if (!parsed.success || exceedsSupportLimit(parsed.data)) return null;
	try {
		agentContext.validate?.({ skills: parsed.data });
	} catch (error) {
		if (error instanceof ValidationError) return null;
		throw error;
	}
	return Promise.all(
		parsed.data.map(async ({ name, content, files = [] }) => ({
			name,
			digest: await sha256Hex(
				canonicalJson([
					content,
					files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
				]),
			),
		})),
	);
}

function activeSkillNames(head: IntegrationRecord, config: Record<string, unknown>) {
	if (!head.enabled || head.kind !== 'agent_context') return [];
	return agentContextConfig.shape.skills.parse(config.skills)?.map((skill) => skill.name) ?? [];
}

export async function prepareRevision(
	version: number,
	head: IntegrationRecord,
	def: IntegrationDefinition,
	paths: SecretPath[],
	live: Record<string, unknown>,
	historical: Record<string, unknown>,
	sources: IntegrationSecretSources,
) {
	const current = snapshot(def, paths, live);
	const selected = snapshot(def, paths, historical);
	const compatible =
		credentialContext(head.kind, current.config) === credentialContext(head.kind, selected.config);
	const currentFields = new Map(current.fields.map(({ key, concrete }) => [key, concrete]));
	const slots = new Map(
		selected.fields.map(({ concrete, key }) => {
			const from = currentFields.get(key);
			const sameRow =
				head.kind !== 'custom_env' ||
				(from &&
					JSON.stringify(getAt(current.config, from.slice(0, -1))) ===
						JSON.stringify(getAt(selected.config, concrete.slice(0, -1))));
			const value = compatible && from && sameRow ? getAt(live, from) : undefined;
			const available = isReferenceSecret(value)
				? sources.references.some((source) => source.backend === value.$secret.backend)
				: sources.inline;
			const previous = available && isStoredSecret(value) ? value : undefined;
			return [key, { concrete, previous }];
		}),
	);
	const credentials = selected.fields.map(({ key, optional }) => ({
		can_clear: optional,
		path: key,
		can_keep: !!slots.get(key)?.previous,
		remove_only: false,
	}));
	for (const { key } of current.fields) {
		if (!slots.has(key))
			credentials.push({ path: key, can_keep: false, can_clear: true, remove_only: true });
	}
	// Independent head writes cannot atomically claim a new skill name across integrations.
	const currentSkills = new Set(activeSkillNames(head, current.config));
	const selectedSkills = activeSkillNames(head, selected.config);
	const settings = {
		requires_skill_edit: selectedSkills.some((name) => !currentSkills.has(name)),
		requires_manual_auth: !compatible && usesRuntimeCredentials(head.kind, selected.config),
		current_version: head.current_version,
		updated_at: head.updated_at,
		current: current.config,
		selected: selected.config,
		credentials,
	};
	// Never hash secret values or reference metadata into a public validator.
	const comparison: IntegrationComparison = {
		...settings,
		etag: await sha256Hex(
			JSON.stringify([head.project_id, head.id, head.kind, def.schemaVersion, version, settings]),
		),
	};
	return {
		comparison,
		selectedSkills,
		authoring(decisions: RestoreCredentials) {
			if (comparison.requires_skill_edit)
				throw new ValidationError(
					'Restore cannot activate new skill names. Add or rename skills in the settings editor first.',
				);
			if (comparison.requires_manual_auth)
				throw new ValidationError(
					'Review runtime credentials in the settings editor before changing this destination.',
				);
			const config = structuredClone(selected.config);
			if (Object.keys(decisions).length !== credentials.length)
				throw new ValidationError('Choose an action for every credential.');
			for (const { path, can_clear } of credentials) {
				const action = decisions[path];
				const slot = slots.get(path);
				if (action === 'clear' && can_clear) {
					if (slot) removeField(config, slot.concrete);
				} else if (slot && action === 'keep' && slot.previous) {
					setAt(
						config,
						slot.concrete,
						isReferenceSecret(slot.previous) ? slot.previous : REDACTED_SECRET,
					);
				} else if (
					slot &&
					typeof action === 'object' &&
					(typeof action.value === 'string' || isReferenceSecret(action.value))
				) {
					setAt(config, slot.concrete, action.value);
				} else
					throw new ValidationError('Invalid credential choice. Review the selected revision.');
			}
			return config;
		},
	};
}
