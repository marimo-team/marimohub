import type { IntegrationKind } from '@/types';

// Data links use U+001F so dots within identifiers round-trip.
export const NAMESPACE_JOINER = '\u001f';

export interface TableSelection {
	namespace: string[];
	table: string;
}

export function supportsTableBrowse(kind: Partial<IntegrationKind> | undefined): boolean {
	return kind?.browse_surfaces?.includes('tables') ?? false;
}

export function supportsObjectBrowse(kind: Partial<IntegrationKind> | undefined): boolean {
	return kind?.browse_surfaces?.includes('objects') ?? false;
}

export function supportsDataOperation(
	kind: IntegrationKind,
	capability: keyof NonNullable<IntegrationKind['data_support']>,
) {
	if (kind.data_support) return kind.data_support[capability];
	if (capability === 'sql') return !!kind.supports_sql;
	if (capability === 'objects' || capability === 'tables')
		return kind.browse_surfaces.includes(capability);
	return false;
}
