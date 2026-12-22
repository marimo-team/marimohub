import type { ReactNode } from 'react';
import { useState } from 'react';
import { CheckCircle2, CircleAlert, Copy, Database } from 'lucide-react';
import { useTimeout } from '@/hooks/useTimeout';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useIntegrationKindsQuery, useProjectQuery, useUserQuery } from '@/api/hooks';
import { useStartSetup, useConnectionSetup } from '@/api/integrationSetup';
import { ApiRequestError } from '@/api/client';
import { supportsIntegrationDataPage } from '@/lib/integrationNotebook';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import { Button, LinkButton, Page } from '@/components/ui';
import { IntegrationEditor } from '../Project/IntegrationEditor';
import { IntegrationEditorGuard } from '../Project/IntegrationEditorGuard';

function ChooseConnection({ pid }: { pid: string }) {
	const [params] = useSearchParams();
	const navigate = useNavigate();
	const start = useStartSetup(pid, params.get('from') === 'chat' ? 'chat' : 'data');
	const kinds = useIntegrationKindsQuery();
	if (kinds.isPending) return <p>Loading connection types…</p>;
	const options = kinds.data?.filter(supportsIntegrationDataPage);
	if (!options?.length) return <p>Connection setup is unavailable.</p>;
	return (
		<>
			<h2 className="mb-3 font-medium">Choose a connection type</h2>
			<div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
				{options.map((kind) => (
					<Button
						key={kind.kind}
						isDisabled={start.isPending}
						onPress={() =>
							start.mutate(kind.kind, {
								onSuccess: ({ request_id }) =>
									void navigate(`/projects/${pid}/connection-setup/${request_id}`, {
										replace: true,
									}),
							})
						}
					>
						{kind.title}
					</Button>
				))}
			</div>
		</>
	);
}

function SetupPanel({
	icon,
	title,
	children,
	alert = false,
}: {
	icon: ReactNode;
	title: string;
	children: ReactNode;
	alert?: boolean;
}) {
	return (
		<div role={alert ? 'alert' : undefined} className="space-y-4 rounded-xl border bg-card p-6">
			<h2 className="flex items-center gap-2 font-semibold">
				{icon}
				{title}
			</h2>
			{children}
		</div>
	);
}

function ManagerRequest({ message }: { message: string }) {
	const { copy, copied } = useCopyToClipboard();
	return (
		<SetupPanel icon={<Database className="size-4" />} title="Request a connection">
			<p>Only a project manager can save a connection. Send them this request.</p>
			<blockquote className="select-all rounded-md bg-muted p-4 leading-relaxed">
				{message}
			</blockquote>
			<Button variant="primary" onPress={() => void copy(message)}>
				<Copy className="size-4" />
				{copied ? 'Copied' : 'Copy request'}
			</Button>
		</SetupPanel>
	);
}

function failureStatus(error: unknown) {
	// Network errors have no HTTP status. Reserve undefined for a form without a failure.
	return error instanceof ApiRequestError ? (error.status ?? 0) : 0;
}

function setupFailure(status: number | undefined) {
	switch (status) {
		case undefined:
			return;
		case 404:
			return {
				message: 'This setup expired or is unavailable. Start again to save a connection.',
				action: 'Start a new setup',
				restart: true,
			};
		case 401:
		case 403:
			return {
				message:
					'You no longer have permission to save this connection. Ask a project manager for help.',
				action: status === 403 ? 'View manager request' : 'Check setup status',
			};
		case 429:
			return {
				message: 'This project has reached its integration limit. Free up a slot, then try again.',
			};
		case 422:
			return { message: 'Check your connection name and configuration, then try again.' };
		default:
			return {
				message: 'Could not confirm this save. Check project integrations before starting again.',
				action: 'Check setup status',
			};
	}
}

function SetupRequest({ pid, id, actor }: { pid: string; id: string; actor: string }) {
	const { query, save, saving } = useConnectionSetup(pid, id, actor);
	const request = query.data;
	const kinds = useIntegrationKindsQuery(request?.status === 'pending' && !request.manager_request);
	const [saveFailure, setSaveFailure] = useState<number>();
	const [expired, setExpired] = useState(false);
	useTimeout(
		() => setExpired(true),
		request?.status === 'pending' && !expired && request.expires_at
			? Math.max(0, Date.parse(request.expires_at) - Date.now())
			: null,
	);
	if (query.isPending) return <p>Loading setup…</p>;
	if (!request)
		return (
			<SetupPanel alert icon={<CircleAlert className="size-4" />} title="Setup unavailable">
				<p>This request expired or is unavailable to your account. Start again from the project.</p>
				<LinkButton to={`/projects/${pid}/connection-setup`}>Start a new setup</LinkButton>
			</SetupPanel>
		);
	if (request.manager_request) return <ManagerRequest message={request.manager_request} />;
	if (request.status === 'completed')
		return (
			<SetupPanel icon={<CheckCircle2 className="size-5 text-primary" />} title="Connection saved">
				<p className="text-muted-foreground">
					Integration ID{' '}
					<code className="select-all rounded bg-muted px-2 py-1 text-foreground">
						{request.integration_id}
					</code>
				</p>
				{request.destination === 'mcp' ? (
					<p>Return to your MCP client and ask it to continue.</p>
				) : request.destination === 'chat' ? (
					<p>Return to your Chat tab and send a message to continue.</p>
				) : (
					<LinkButton variant="primary" to={`/projects/${pid}/data/${request.integration_id}`}>
						Open in Data
					</LinkButton>
				)}
			</SetupPanel>
		);
	if (request.status !== 'pending')
		return <p>Already submitted. Check project integrations before starting another setup.</p>;
	if (kinds.isPending) return <p>Loading form…</p>;
	const kind = kinds.data?.find((item) => item.kind === request.kind);
	if (!kind) return <p>Connection type unavailable.</p>;
	// Expiry closes an editable form, but an accepted save can still be recovered by ID.
	const problem = setupFailure(query.error ? failureStatus(query.error) : saveFailure);
	const failure = saving ? undefined : expired && !problem?.action ? setupFailure(404) : problem;
	const blocked = !!failure?.action;
	return (
		<IntegrationEditorGuard>
			<h2 className="mb-3 font-medium">{kind.title}</h2>
			<p className="mb-4 text-muted-foreground">
				Enter credentials only in this form. Never paste them into Chat or an MCP client.
			</p>
			{failure && (
				<div
					role="alert"
					ref={(node) => node?.scrollIntoView?.({ block: 'nearest' })}
					className="mb-4 scroll-mt-44 space-y-3 rounded-md border border-destructive/40 bg-card p-4"
				>
					<p className="text-destructive">{failure.message}</p>
					{blocked && (
						<LinkButton
							to={
								failure.restart
									? `/projects/${pid}/connection-setup?from=${request.destination}`
									: `/projects/${pid}/connection-setup/${id}`
							}
							target="_blank"
							rel="noopener noreferrer"
						>
							{failure.action}
						</LinkButton>
					)}
				</div>
			)}
			<div inert={blocked}>
				<IntegrationEditor
					scope={{ pid }}
					kind={kind}
					onDone={() => {}}
					onSetupSave={async (name, config) => {
						if (blocked) return;
						setSaveFailure(undefined);
						try {
							await save(name, config);
						} catch (err) {
							setSaveFailure(failureStatus(err));
						}
					}}
				/>
			</div>
		</IntegrationEditorGuard>
	);
}

export default function ConnectionSetupPage() {
	const { pid = '', requestId } = useParams();
	const { data: project } = useProjectQuery(pid);
	const { data: user } = useUserQuery();
	return (
		<Page title="Set up a connection" context={project.name}>
			<div className="mx-auto max-w-3xl text-sm">
				{user &&
					(requestId ? (
						<SetupRequest
							key={JSON.stringify([pid, requestId, user.id])}
							pid={pid}
							actor={user.id}
							id={requestId}
						/>
					) : (
						<ChooseConnection pid={pid} />
					))}
			</div>
		</Page>
	);
}
