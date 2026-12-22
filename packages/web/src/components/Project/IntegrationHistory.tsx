import { useState } from 'react';
import { toast } from 'sonner';
import type { IntegrationsScope } from '@/api/hooks';
import { useIntegrationVersions } from '@/api/hooks';
import { ApiRequestError } from '@/api/client';
import { useIntegrationComparison, useRestoreIntegration } from '@/api/integrationHistory';
import type { CredentialChoices } from '@/api/integrationHistory';
import type { IntegrationEntry, IntegrationKind } from '@/types';
import { Callout } from '@/components/ui/Callout';
import { Button } from '@/components/ui';
import { OrgIntegrationImpact } from './OrgIntegrationImpact';
import type { OrgImpact } from './OrgIntegrationImpact';
import { RevisionFields } from './RevisionFields';

interface HistoryProps {
	scope: IntegrationsScope;
	entry: IntegrationEntry;
	kind: IntegrationKind;
	etag: string;
	impact: OrgImpact | null;
	blocked: boolean;
	onBack: () => void;
	onDone: () => void;
}

function lostAccess(error: unknown) {
	return error instanceof ApiRequestError && [401, 403, 404].includes(error.status ?? 0);
}

function AccessLost() {
	return (
		<Callout variant="error">
			The integration is gone or you no longer have access. Close the editor and reopen settings to
			check.
		</Callout>
	);
}

export function IntegrationHistory(props: HistoryProps) {
	const { entry, scope, onBack } = props;
	const history = useIntegrationVersions(scope, entry.id, 'settings');
	const [selected, setSelected] = useState<number>();
	if (lostAccess(history.error)) return <AccessLost />;
	if (selected !== undefined && !history.isError)
		return (
			<Comparison
				key={selected}
				{...props}
				version={selected}
				onHistory={() => setSelected(undefined)}
			/>
		);
	const versions = history.data?.pages.flatMap((page) => page.items);
	if (versions?.some((item) => item.version > entry.current_version))
		return (
			<Callout variant="error">
				A newer revision is available. Reopen settings to review it.
			</Callout>
		);
	return (
		<section className="space-y-3 text-sm">
			<Button size="sm" onPress={onBack}>
				Back to settings
			</Button>
			<h3 className="font-medium">Revision history · {entry.name}</h3>
			<p>
				Compare saved settings with v{entry.current_version}. Restoring adds a revision. Deleting
				the integration permanently removes its history.
			</p>
			{history.isError ? (
				<p role="alert">Could not load history. Reopen settings to retry.</p>
			) : !versions ? (
				<output>Loading revisions…</output>
			) : (
				<ul className="divide-y">
					{versions.map((item) => (
						<li key={item.version} className="flex items-center justify-between gap-2 py-3">
							<div className="min-w-0 wrap-anywhere">
								<strong>v{item.version}</strong> · {new Date(item.created_at).toLocaleString()} ·{' '}
								{item.created_by}
								<div className="text-muted-foreground">
									Schema v{item.kind_schema_version} {item.change_note && <>· {item.change_note}</>}
								</div>
							</div>
							{item.version === entry.current_version ? (
								'Current'
							) : (
								<Button size="sm" onPress={() => setSelected(item.version)}>
									Compare v{item.version}
								</Button>
							)}
						</li>
					))}
				</ul>
			)}
			{history.hasNextPage && (
				<Button
					size="sm"
					isDisabled={history.isFetching}
					onPress={() => void history.fetchNextPage()}
				>
					Older revisions
				</Button>
			)}
		</section>
	);
}

function Comparison({
	entry,
	scope,
	etag,
	version,
	impact,
	blocked,
	kind,
	onBack,
	onHistory,
	onDone,
}: HistoryProps & { version: number; onHistory: () => void }) {
	const comparison = useIntegrationComparison(scope, entry.id, version, etag);
	const restore = useRestoreIntegration(scope);
	const [choices, setChoices] = useState<CredentialChoices>({});
	const [reviewed, setReviewed] = useState<OrgImpact['data']>();
	const data = comparison.data;
	const [opened, setOpened] = useState<string>();
	if (!opened && comparison.isSuccess && comparison.isFetchedAfterMount)
		setOpened(comparison.data.comparisonTag);
	const confirmed = !!reviewed && reviewed === impact?.data;
	if (lostAccess(restore.error) || lostAccess(comparison.error)) return <AccessLost />;
	const stale =
		(restore.error instanceof ApiRequestError && restore.error.status === 412) ||
		data?.updated_at !== entry.updated_at ||
		data?.current_version !== entry.current_version ||
		opened !== data?.comparisonTag;
	const ready = data?.credentials.every(({ path }) => {
		const choice = choices[path];
		if (typeof choice !== 'object') return !!choice;
		return typeof choice.value === 'string' ? !!choice.value : !!choice.value.$secret.locator;
	});
	const disabled =
		blocked ||
		data?.requires_manual_auth ||
		data?.requires_skill_edit ||
		stale ||
		!ready ||
		(scope === 'org' && !confirmed) ||
		restore.isPending ||
		comparison.isFetching;
	const submit = () => {
		if (disabled || !opened) return;
		restore.mutate(
			{ id: entry.id, version, etag: opened, credentials: choices, confirmed },
			{
				onSuccess: (result) => {
					toast.success(`Restored v${version} as v${result.current_version}`);
					onDone();
				},
			},
		);
	};
	return (
		<section className="space-y-4 text-sm" inert={restore.isPending}>
			<Button size="sm" onPress={onHistory}>
				Back to revision history
			</Button>
			{comparison.isError ? (
				<p role="alert">
					Cannot compare this revision. It may be unavailable or incompatible with the current
					schema.
				</p>
			) : !data || !comparison.isFetchedAfterMount ? (
				<output>Comparing settings…</output>
			) : stale ? (
				<Callout variant="error">
					This comparison changed. Nothing was restored. Reopen settings to review the latest
					revision.
				</Callout>
			) : (
				<>
					<h3 className="font-medium">Restore v{version} as a new revision</h3>
					<p>The name and enabled state stay the same. Previous credentials are never restored.</p>
					<RevisionFields
						data={data}
						version={version}
						choices={choices}
						setChoices={setChoices}
						kind={kind}
					/>
					{data.requires_manual_auth && (
						<p
							role="alert"
							className="rounded-md border border-destructive/30 bg-destructive/5 p-3"
						>
							These settings could send runtime credentials to a different destination. Review
							authentication in the settings editor instead.
						</p>
					)}
					{data.requires_skill_edit && (
						<Callout variant="warning">
							<p>
								This revision adds skill names that are no longer active here. Add or rename the
								skills in settings first so the editor can check for conflicts.
							</p>
							<Button size="sm" className="mt-2" onPress={onBack}>
								Edit skills in settings
							</Button>
						</Callout>
					)}
					{impact && !data.requires_skill_edit && (
						<>
							<OrgIntegrationImpact impact={impact} />
							<label className="flex items-center gap-2">
								<input
									type="checkbox"
									aria-label="I reviewed the project impact of restoring this org default."
									disabled={blocked}
									checked={confirmed}
									onChange={(event) => setReviewed(event.target.checked ? impact.data : undefined)}
								/>
								I reviewed the project impact of restoring this org default.
							</label>
						</>
					)}
					{restore.isError && (
						<p role="alert">
							{kind.kind === 'agent_context' &&
							restore.error instanceof ApiRequestError &&
							restore.error.status === 422
								? 'Restore failed. Check for duplicate skill names in active integrations and deployment skills.'
								: 'Restore failed. Check required credentials, references and access before retrying.'}
						</p>
					)}
					<Button variant="primary" isDisabled={disabled} onPress={submit}>
						Restore v{version} as new revision
					</Button>
				</>
			)}
		</section>
	);
}
