import { integrationTiming } from './integrationEditorUtils';
import { ApiRequestError } from '@/api/client';
import { projectOverride, useConnectionInventory } from '@/api/connectionInventory';
import type { Connection, ProjectOverrides } from '@/api/connectionInventory';
import { Callout } from '@/components/ui/Callout';
import { Button } from '@/components/ui';
import type { IntegrationEntry } from '@/types';

export function useOrgImpact(entry?: IntegrationEntry) {
	const inventory = useConnectionInventory(!!entry);
	if (!entry) return null;
	const scan = inventory.isFetchedAfterMount && inventory.isSuccess ? inventory.data : undefined;
	const row = scan?.connections.find((item) => item.scope === 'org' && item.id === entry.id);
	// Pages are independent scans. Counts alone cannot detect a replaced override.
	const inconsistent =
		scan &&
		row &&
		(row.projects.length !== scan.scanned ||
			row.projects.some(
				({ id, shadowed }) => shadowed !== !!projectOverride(scan.locals, id, entry.name),
			));
	const data = inconsistent ? undefined : scan;
	const stale = row
		? row.updated_at !== entry.updated_at ||
			row.name !== entry.name ||
			row.enabled !== entry.enabled
		: !!data?.scanned;
	const loading = inventory.fetchStatus !== 'idle' || !inventory.isFetchedAfterMount;
	const unavailable =
		inventory.error instanceof ApiRequestError &&
		(inventory.error.code === 'NETWORK_ERROR' || (inventory.error.status ?? 0) >= 500);
	const noCoverage = !!data?.partial && data.scanned === 0;
	return {
		entry,
		data,
		row,
		stale,
		loading,
		blocked: stale || !data || loading || noCoverage,
		canReviewDisable: entry.enabled && !loading && !stale && (unavailable || noCoverage),
		refresh: inventory.refetch,
	};
}

export type OrgImpact = NonNullable<ReturnType<typeof useOrgImpact>>;

function ProjectList({
	row,
	locals,
	name,
}: {
	row: Connection;
	locals: ProjectOverrides;
	name: string;
}) {
	return (
		<ul className="max-h-52 overflow-y-auto divide-y">
			{row.projects.map(({ id, name: project }) => {
				const status =
					projectOverride(locals, id, name) ??
					(row.enabled ? 'Inherits' : 'Would inherit if enabled');
				return (
					<li key={id} className="flex justify-between gap-2 py-1">
						<span className="min-w-0 wrap-anywhere">
							{project}{' '}
							<span className="block text-xs text-muted-foreground sm:inline">({id})</span>
						</span>
						<span className="max-w-1/2 shrink-0 text-right font-medium">{status}</span>
					</li>
				);
			})}
		</ul>
	);
}

export function OrgIntegrationImpact({
	impact,
	draftName,
}: {
	impact: OrgImpact;
	draftName?: string;
}) {
	const { entry, data, row, stale, loading, refresh } = impact;
	const timing = integrationTiming(
		entry.kind,
		'Sandbox changes apply to new sessions and job runs. Restart existing sessions to pick them up. Restored snapshots can retain old files and values.',
	);
	return (
		<section
			aria-label="Project impact"
			className="space-y-2 rounded-lg border bg-muted/30 p-3 text-sm"
		>
			<div className="flex items-center justify-between">
				<strong>Project impact</strong>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					isDisabled={loading}
					onPress={() => void refresh()}
				>
					Refresh preview
				</Button>
			</div>
			<p>
				This scan shows which accessible projects can inherit the default. It cannot show actual
				usage. Overrides can change after the scan.
			</p>
			{loading ? (
				<output>Checking projects…</output>
			) : stale ? (
				<Callout variant="error">
					This default changed or was removed. Reopen Org defaults to review the latest version.
				</Callout>
			) : !data ? (
				<Callout variant="error">
					Preview incomplete. Could not load projects. Refresh the preview to retry.
				</Callout>
			) : (
				<>
					{data.partial && (
						<Callout variant="warning">
							Incomplete scan. Other projects may also be affected.
						</Callout>
					)}
					{row ? (
						<>
							<strong className="block wrap-anywhere">
								“{entry.name}” · {row.projects.length}{' '}
								{row.projects.length === 1 ? 'project' : 'projects'} scanned
							</strong>
							<ProjectList row={row} locals={data.locals} name={row.name} />
							{draftName && draftName !== entry.name && (
								<>
									<strong className="block wrap-anywhere">After rename to “{draftName}”</strong>
									<ProjectList row={row} locals={data.locals} name={draftName} />
								</>
							)}
						</>
					) : (
						<p>No projects were scanned. Impact is unknown.</p>
					)}
				</>
			)}
			<p>
				Disabling a project override blocks inheritance. Deleting it restores inheritance if the
				default is enabled.
			</p>
			<p>{timing.text}</p>
			{timing.sandbox && (
				<p className="font-medium">
					A broken default can prevent launches in projects that inherit it.
				</p>
			)}
		</section>
	);
}
