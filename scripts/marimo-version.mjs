import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isStableVersion } from './release-version.mjs';

const dockerPin = /^ARG MARIMO_VERSION=(\d+\.\d+\.\d+)$/m;
const pins = [
	['images/marimo-sandbox/Dockerfile', dockerPin],
	['examples/sandbox-image/Dockerfile', dockerPin],
	['scripts/test-app-source.py', /"marimo==(\d+\.\d+\.\d+)"/],
];

function readPin([path, pattern]) {
	const file = new URL(`../${path}`, import.meta.url);
	const source = readFileSync(file, 'utf8');
	const match = source.match(pattern);
	if (!match) throw new Error(`Missing marimo pin in ${path}`);
	return { file, source, pattern, version: match[1] };
}

export function marimoVersion() {
	return readPin(pins[0]).version;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [command, next] = process.argv.slice(2);
	const current = marimoVersion();
	if (!command) {
		console.log(current);
	} else if (command === '--check' || (command === '--set' && isStableVersion(next))) {
		const files = pins.map(readPin);
		for (const { file, source, pattern, version } of files) {
			if (command === '--set') {
				writeFileSync(
					file,
					source.replace(pattern, (match) => match.replace(version, next)),
				);
			} else if (version !== current) {
				throw new Error(`${file.pathname} must pin marimo ${current}`);
			}
		}
	} else {
		throw new Error('Usage: node scripts/marimo-version.mjs [--check | --set X.Y.Z]');
	}
}
