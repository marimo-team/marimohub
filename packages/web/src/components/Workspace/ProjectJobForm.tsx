import { Suspense } from 'react';
import type { ComponentProps } from 'react';
import { useInvalidate } from '@/api/mutation';
import { projectJobsKey } from '@/api/projectJobs';
import { DialogModal } from '@/components/ui/Dialog';
import { PageFallback } from '@/components/ui/PageFallback';
import { lazyRoute } from '@/lib/lazyRoute';

const JobFormDialog = lazyRoute(async () => {
	const module = await import('@/components/Jobs/JobFormDialog');
	return { default: module.JobFormDialog };
});

type Props = Omit<ComponentProps<typeof JobFormDialog>, 'isOpen' | 'onSaved'>;

export function ProjectJobForm({ onClose, ...props }: Props) {
	const invalidate = useInvalidate();
	const refresh = () => invalidate(projectJobsKey(props.projectId));
	return (
		<Suspense
			fallback={
				<DialogModal isOpen title="Loading job form" onClose={onClose}>
					<PageFallback />
				</DialogModal>
			}
		>
			<JobFormDialog
				{...props}
				isOpen
				onSaved={props.job ? undefined : refresh}
				onClose={() => {
					onClose();
					// Closing an edit after a revision conflict must refresh the row too.
					if (props.job) refresh();
				}}
			/>
		</Suspense>
	);
}
