export function canonicalJson(input: unknown): string {
	return JSON.stringify(input, (_key, value: unknown) => {
		if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
		return Object.fromEntries(
			Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		);
	});
}
