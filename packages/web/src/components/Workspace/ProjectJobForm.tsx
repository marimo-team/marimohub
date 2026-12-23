import { Suspense } from 'react';
import type { ComponentProps } from 'react';
import { DialogModal } from '@/components/ui/Dialog';
import { PageFallback } from '@/components/ui/PageFallback';
import { lazyRoute } from '@/lib/lazyRoute';

const JobFormDialog = lazyRoute(async () => {
	const module = await import('@/components/Jobs/JobFormDialog');
	return { default: module.JobFormDialog };
});

type Props = Omit<ComponentProps<typeof JobFormDialog>, 'isOpen' | 'onSaved'>;

export function ProjectJobForm({ onClose, ...props }: Props) {
	return (
		<Suspense
			fallback={
				<DialogModal isOpen title="Loading job form" onClose={onClose}>
					<PageFallback />
				</DialogModal>
			}
		>
			<JobFormDialog {...props} isOpen onClose={onClose} />
		</Suspense>
	);
}
