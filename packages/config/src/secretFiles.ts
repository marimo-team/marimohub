import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { decodeUtf8PreservingBom } from '@marimo-hub/core/text';
import type { Env } from './env';
import { ConfigError } from './errors';
import { CONFIG_SECRET_FILES } from './spec';

function readSecretFile(path: string, variable: string): string {
	let value: string;
	try {
		// A mounted symlink may rotate between validation and read. Pin its target.
		const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
		try {
			if (!fstatSync(fd).isFile()) throw new Error('Expected a regular file');
			value = decodeUtf8PreservingBom(readFileSync(fd), { fatal: true }).replace(/\r?\n$/, '');
		} finally {
			closeSync(fd);
		}
	} catch {
		throw new ConfigError(`Cannot read ${variable} as a regular UTF-8 file.`, { variable });
	}
	if (!value.trim()) {
		throw new ConfigError(`The secret file specified by ${variable} is empty.`, { variable });
	}
	return value;
}

// Only metadata administration commands need the schema owner's credentials.
function runtimeSecret(id: string): boolean {
	return id !== 'MARIMOHUB_METADATA_ADMIN_POSTGRES_URL';
}

export function resolveSecretFiles(env: Env, include = runtimeSecret): Env {
	let resolved: Env | undefined;
	for (const [variable, id] of CONFIG_SECRET_FILES) {
		const path = env[variable];
		if (path === undefined || !include(id)) continue;
		if (env[id]) {
			throw new ConfigError(`Set only one of ${id} and ${variable}.`, { variable });
		}
		resolved ??= { ...env };
		resolved[id] = readSecretFile(path, variable);
		delete resolved[variable];
	}
	return resolved ?? env;
}
