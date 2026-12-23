import { Button } from '@/components/ui/Button';

export interface JobAccess {
	refreshing: boolean;
	retryRefresh?: () => void;
}

export function JobAccessAlert({ refreshing, retryRefresh }: JobAccess) {
	if (!retryRefresh) return null;
	return (
		<div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs">
			Could not verify access.
			<Button type="button" size="sm" isDisabled={refreshing} onPress={retryRefresh}>
				Retry refresh
			</Button>
		</div>
	);
}
