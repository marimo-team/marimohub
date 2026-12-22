import { lazy, Suspense, useState } from 'react';
import { Pencil, Plus, RefreshCw } from 'lucide-react';
import { useChatMcpServers } from '@/api/conversations';
import type { ChatMcpServer, ConversationKeys } from '@/api/conversations';
import { Button, IconButton } from '@/components/ui';
import { ContextPicker } from './ContextPicker';

const Editor = lazy(async () => ({
	default: (await import('../Project/ProjectIntegrationsDialog')).FocusedIntegrationEditor,
}));

interface McpPickerProps {
	keys: ConversationKeys;
	cid: string | null;
	creating: boolean;
	onClose: () => void;
	onChange: (id: string, excluded: boolean) => Promise<void>;
}

function serverLabel(server: ChatMcpServer) {
	const scope = server.scope === 'org' ? 'Organization' : 'Project';
	if (server.excluded) return `${scope} · Excluded`;
	if (!server.issue) return scope;
	return `${scope} · ${server.tools.length > 0 ? 'Limited' : 'Unavailable'}`;
}

export function McpPicker({ keys, cid, creating, onClose, onChange }: McpPickerProps) {
	const { catalog, refresh } = useChatMcpServers(keys, cid);
	const [editing, setEditing] = useState<ChatMcpServer | 'new'>();
	const [save, setSave] = useState<'idle' | 'saving' | 'failed'>('idle');
	const saving = save === 'saving';
	const disabled = saving || !keys.verified;
	const servers = catalog.isError ? [] : (catalog.data?.servers ?? []);
	const toggle = async (server: ChatMcpServer) => {
		setSave('saving');
		try {
			await onChange(server.id, !server.excluded);
			setSave('idle');
			if (cid) void refresh();
		} catch {
			setSave('failed');
		}
	};
	const controls = (server: ChatMcpServer) => (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center gap-2">
				<h3 className="mr-auto font-semibold wrap-anywhere">{server.name}</h3>
				{server.can_manage && (
					<Button
						size="sm"
						variant="ghost"
						isDisabled={disabled}
						onPress={() => setEditing(server)}
					>
						<Pencil className="size-3.5" aria-hidden />
						Edit server
					</Button>
				)}
				<Button
					size="sm"
					className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
					isDisabled={!keys.verified}
					isPending={creating || saving || catalog.isFetching}
					onPress={() => void toggle(server)}
				>
					{server.excluded ? 'Include in this chat' : 'Exclude from this chat'}
				</Button>
			</div>
			{server.issue && <p className="text-xs text-muted-foreground">{server.issue}</p>}
			{server.excluded && (
				<p className="text-xs text-muted-foreground">Include this server to discover its tools.</p>
			)}
		</div>
	);
	const groups = servers.map((server) => ({
		id: server.id,
		name: server.name,
		scope: serverLabel(server),
		items: server.tools.map((tool) => ({
			id: `${server.id}:${tool}`,
			name: tool,
			description: null,
			source: server.name,
		})),
	}));
	let status;
	if (catalog.isPending) status = <output>Discovering MCP tools…</output>;
	else if (catalog.isError) status = <p role="alert">MCP servers are unavailable.</p>;
	else if (servers.length === 0)
		status = <output>No MCP servers are enabled for this project.</output>;
	return (
		<>
			<ContextPicker
				title="MCP servers"
				saving={saving}
				groups={groups}
				groupLabel="Servers"
				searchLabel="MCP servers and tools"
				status={status}
				onClose={onClose}
				renderGroup={(id) => {
					const server = servers.find((s) => s.id === id);
					return server && <div className="border-b px-5 py-3">{controls(server)}</div>;
				}}
				renderDetails={(id) => {
					const [serverId, tool] = id.split(':');
					const server = servers.find((s) => s.id === serverId);
					if (!server) return <p role="alert">This server is unavailable.</p>;
					return (
						<div className="space-y-4">
							<div>
								<h3 className="font-mono font-medium wrap-anywhere">{tool}</h3>
								<p className="mt-1 text-xs text-muted-foreground">
									{server.tools.includes(tool)
										? 'Tool use requires approval or a remembered permission.'
										: 'This tool is unavailable.'}
								</p>
							</div>
							{controls(server)}
						</div>
					);
				}}
				footer={
					<div className="space-y-2 border-t px-5 py-3">
						{save === 'failed' && (
							<p role="alert" className="text-destructive">
								Could not update this chat. Try again.
							</p>
						)}
						<div className="flex items-center gap-2">
							<span className="mr-auto text-xs text-muted-foreground">
								{creating
									? 'Creating chat…'
									: saving
										? 'Saving changes…'
										: 'Exclusions apply only to this chat.'}
							</span>
							<IconButton
								label="Refresh MCP servers"
								isDisabled={disabled || catalog.isFetching}
								onPress={() => void refresh()}
							>
								<RefreshCw className="size-4" />
							</IconButton>
							{!catalog.isError && catalog.data?.can_create && (
								<Button size="sm" isDisabled={disabled} onPress={() => setEditing('new')}>
									<Plus className="size-4" aria-hidden />
									Add server
								</Button>
							)}
						</div>
					</div>
				}
			/>
			{editing && (
				<Suspense fallback={null}>
					<Editor
						scope={editing !== 'new' && editing.scope === 'org' ? 'org' : { pid: keys.pid }}
						isDisabled={!keys.verified}
						kind="mcp_server"
						entryId={editing === 'new' ? undefined : editing.id}
						onClose={() => setEditing(undefined)}
					/>
				</Suspense>
			)}
		</>
	);
}
