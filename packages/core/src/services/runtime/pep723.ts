// uv's recognition rule (verified empirically): a column-0 line that is
// exactly `# /// script` declares metadata; trailing whitespace or indentation
// means none. Block validity is deliberately unchecked — a malformed block
// should fail the launch's `uv export` with uv's own diagnostic, not be
// silently ignored here.
const SCRIPT_TAG = /^# \/\/\/ script\r?$/m;

/** Whether `code` declares a PEP 723 `# /// script` metadata block. */
export function hasInlineScriptMetadata(code: string): boolean {
	return SCRIPT_TAG.test(code);
}

export function inlineScriptToml(code: string): string | undefined {
	const tag = SCRIPT_TAG.exec(code);
	if (!tag) return;
	const lines: string[] = [];
	for (const line of code.slice(tag.index + tag[0].length + 1).split(/\r?\n/)) {
		if (line === '# ///') return lines.join('\n');
		if (!line.startsWith('#')) return;
		lines.push(line.slice(line.startsWith('# ') ? 2 : 1));
	}
}
