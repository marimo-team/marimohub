import type { IntegrationBrowseCapability, IntegrationKind } from '@/types';

// The API and Data links use U+001F so dots within identifiers round-trip.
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

export function tableBrowseCapability(
	capability: IntegrationBrowseCapability | undefined,
): IntegrationBrowseCapability['surfaces']['tables'] | undefined {
	return capability?.surfaces.tables;
}

export function objectBrowseCapability(
	capability: IntegrationBrowseCapability | undefined,
): IntegrationBrowseCapability['surfaces']['objects'] | undefined {
	return capability?.surfaces.objects;
}
