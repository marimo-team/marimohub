import { useInfiniteQuery } from '@tanstack/react-query';
import { BookOpen, CalendarClock, History, Plus } from 'lucide-react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { notebooksQueryOptions, useCapabilitiesQuery, useProjectQuery } from '@/api/hooks';
import { useInvalidate } from '@/api/mutation';
import { projectJobsKey } from '@/api/projectJobs';
import { JobFormDialog } from '@/components/Jobs/JobFormDialog';
import { Button, DialogModal, EmptyState, Page, SearchField } from '@/components/ui';
import { PageFallback } from '@/components/ui/PageFallback';
import { useDialogTarget } from '@/hooks/useDialogTarget';
import type { NotebookEntry } from '@/types';
import { canEditProject } from '@/lib/roles';
import { ProjectJobCatalog } from './ProjectJobCatalog';
import { ProjectJobList, useJobSearch } from './ProjectJobList';
import { ProjectRuns } from './ProjectRuns';

export function ProjectJobsPage() {
	const { pid = '' } = useParams();
	const project = useProjectQuery(pid);
	const capabilities = useCapabilitiesQuery();
	const [params] = useSearchParams();
	const catalog = params.get('tab') === 'jobs';
	if (capabilities.isPending) return <PageFallback />;
	if (capabilities.isError)
		return (
			<div role="alert" className="m-auto space-y-3 p-8">
				<p>Could not check job availability.</p>
				<Button onPress={() => void capabilities.refetch()}>Retry</Button>
			</div>
		);
	if (!capabilities.data.jobs?.available)
		return (
			<div className="m-auto p-8">
				<EmptyState
					icon={<CalendarClock />}
					message="Jobs are not enabled"
					description="Scheduled notebook runs are unavailable on this deployment."
				/>
			</div>
		);
	return (
		<Page
			title="Jobs"
			context={project.data.name}
			width="wide"
			mobileActions="inline"
			actions={canEditProject(project.data.your_role) && <NewJob key={pid} pid={pid} />}
		>
			<nav aria-label="Project jobs" className="mb-4 flex gap-5 border-b text-sm font-medium">
				{[
					{ name: 'Runs', to: '.', icon: History, active: !catalog },
					{ name: 'Jobs', to: '?tab=jobs', icon: CalendarClock, active: catalog },
				].map(({ name, to, icon: Icon, active }) => (
					<Link
						key={name}
						to={to}
						aria-current={active ? 'page' : undefined}
						className="-mb-px flex items-center gap-2 border-b-2 border-transparent px-1 py-3 text-muted-foreground hover:text-foreground aria-[current=page]:border-primary aria-[current=page]:text-foreground"
					>
						<Icon className="size-4" />
						{name}
					</Link>
				))}
			</nav>
			{catalog ? <ProjectJobCatalog key={pid} pid={pid} /> : <ProjectRuns key={pid} pid={pid} />}
		</Page>
	);
}

function NewJob({ pid }: { pid: string }) {
	const dialog = useDialogTarget<{ notebook?: NotebookEntry }>();
	const invalidate = useInvalidate();
	return (
		<>
			<Button variant="primary" onPress={() => dialog.open({})}>
				<Plus className="size-4" />
				New job
			</Button>
			{dialog.target?.notebook ? (
				<JobFormDialog
					isOpen
					projectId={pid}
					notebookId={dialog.target.notebook.id}
					notebookTitle={dialog.target.notebook.title || dialog.target.notebook.id}
					onClose={dialog.close}
					onSaved={() => invalidate(projectJobsKey(pid))}
				/>
			) : (
				dialog.isOpen && (
					<NotebookPicker
						pid={pid}
						onPick={(notebook) => dialog.open({ notebook })}
						onClose={dialog.close}
					/>
				)
			)}
		</>
	);
}

function NotebookPicker({
	pid,
	onPick,
	onClose,
}: {
	pid: string;
	onPick: (notebook: NotebookEntry) => void;
	onClose: () => void;
}) {
	const { field, q, pending } = useJobSearch('Search notebooks');
	const notebooks = useInfiniteQuery(notebooksQueryOptions(pid, q ? { q } : {}));
	return (
		<DialogModal isOpen onClose={onClose} title="Choose a notebook">
			<SearchField {...field} className="mb-3" />
			<ProjectJobList
				searchPending={pending}
				query={notebooks}
				noun="notebooks"
				empty={
					<EmptyState
						message={q ? 'No matching notebooks' : 'No notebooks yet'}
						description={q ? undefined : 'Create a notebook before adding a job.'}
					/>
				}
			>
				{!!notebooks.data?.length && (
					<div className="divide-y">
						{notebooks.data.map((n) => (
							<button
								key={n.id}
								type="button"
								onClick={() => onPick(n)}
								className="flex w-full items-center gap-3 rounded-md px-2 py-3 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
							>
								<BookOpen className="size-4 shrink-0 text-muted-foreground" />
								<span className="min-w-0">
									<span className="block truncate text-sm font-medium">{n.title || n.id}</span>
									<span className="block truncate text-xs text-muted-foreground">{n.id}</span>
								</span>
							</button>
						))}
					</div>
				)}
			</ProjectJobList>
		</DialogModal>
	);
}
