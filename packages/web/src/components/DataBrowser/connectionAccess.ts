import type {
	IntegrationBrowseCapability,
	IntegrationCapabilities,
	IntegrationEntry,
	IntegrationKind,
	IntegrationOperation,
	ProjectRole,
} from '@/types';
import {
	supportsTableBrowse,
	supportsObjectBrowse,
	supportsDataOperation,
} from '@/lib/integrationBrowse';
import { canEditProject, canManageProject } from '@/lib/roles';

function canCheck(operation: IntegrationOperation | undefined) {
	return (
		!operation ||
		operation.status === 'available' ||
		(operation.status === 'check_required' && operation.next_action === 'check_connection')
	);
}

function summaryOnlyReason(entry: IntegrationEntry, role: ProjectRole | null) {
	if (entry.shadowed) return 'A project connection overrides this shared connection.';
	if (!entry.enabled) return 'This connection is disabled.';
	if (!canEditProject(role)) return 'You have read-only access to this connection summary.';
}

function needsConnectionCheck(entry: IntegrationEntry, role: ProjectRole | null) {
	const caps = entry.capabilities;
	if (!caps) return true;
	return (
		canCheck(caps.tables) ||
		canCheck(caps.objects) ||
		(canManageProject(role) && canCheck(caps.sql)) ||
		((caps.notebook.status === 'check_required' || entry.kind === 'sqlserver') &&
			canCheck(caps.notebook))
	);
}

export function connectionAccess(entry: IntegrationEntry | undefined, role: ProjectRole | null) {
	const summary = entry && summaryOnlyReason(entry, role);
	return { summary, check: !!entry && !summary && needsConnectionCheck(entry, role) };
}

// A cached live result must never override a newer denial from the project list.
export function connectionOperations(
	entry: IntegrationEntry,
	kind: IntegrationKind,
	live?: IntegrationBrowseCapability,
) {
	const listed = entry.capabilities;
	const checked = live?.capabilities;
	const { tables, objects, query } = live?.surfaces ?? {};
	type LegacyStatus = {
		available: boolean;
		preview?: boolean;
		download?: boolean;
		write?: boolean;
	};
	function allowed(
		key: keyof IntegrationCapabilities,
		surface: LegacyStatus,
		flag: keyof LegacyStatus = 'available',
	) {
		if (!canCheck(listed?.[key])) return false;
		return checked ? checked[key].status === 'available' : surface[flag] === true;
	}
	const notebook = checked?.notebook ?? listed?.notebook;
	const personal =
		live?.surfaces.personal_sign_in &&
		notebook?.status === 'unavailable' &&
		notebook.reason === 'personal_sign_in';
	return {
		notebook:
			kind.data_support?.notebook !== false &&
			canCheck(listed?.notebook) &&
			(!notebook || notebook.status === 'available' || !!personal),
		tables:
			tables && supportsTableBrowse(kind)
				? {
						...tables,
						available: allowed('tables', tables),
						preview: allowed('table_preview', tables, 'preview'),
					}
				: undefined,
		objects:
			objects && supportsObjectBrowse(kind)
				? {
						...objects,
						available: allowed('objects', objects),
						preview: allowed('object_preview', objects, 'preview'),
						download: allowed('object_download', objects, 'download'),
						write: allowed('object_write', objects, 'write'),
					}
				: undefined,
		showSql: query !== undefined || supportsDataOperation(kind, 'sql'),
		sql: !!query && allowed('sql', query),
	};
}

export function operationHint(operation?: IntegrationOperation) {
	if (!operation || operation.status === 'available') return;
	switch (operation.next_action) {
		case 'open_editor':
			return 'Open a notebook editor to check this connection.';
		case 'enable_full_mode':
			return 'Ask an administrator to enable full data browsing.';
		case 'enable_sql':
			return 'SQL is disabled on this deployment.';
		case 'install_adapter':
			return 'This deployment lacks the required adapter.';
		case 'sign_in':
			return 'Sign in interactively to use this connection.';
		case 'approve_provider':
		case 'enable_personal_sign_in':
			return 'Ask an administrator to enable personal sign-in for this provider.';
		case 'edit_connection':
		case 'review_connection':
			return 'Review this connection in Integration settings.';
		case 'enable_browser':
			return 'Data browsing is disabled on this deployment.';
		case 'enable_connection':
			return 'This connection is disabled.';
		case 'use_project_connection':
			return 'Use the project connection instead.';
		case 'enable_preview_runtime':
			return 'Ask an administrator to enable a preview runtime.';
		case 'retry':
			return 'Try again later.';
		case 'open_exclusive_editor':
			return 'Sign in from an exclusive notebook editor.';
		case 'check_connection':
		case 'choose_another_connection':
			return;
		case 'request_scope':
		case 'request_access':
			return 'Your current access does not allow this operation.';
	}
}
