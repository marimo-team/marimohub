import { useState, useSyncExternalStore } from 'react';
import { currentStopDecision, decideStop, subscribeStopDecision } from '@/api/sessionStop';
import { useUsersQuery } from '@/api/hooks';
import { UserLabel } from './UserLabel';
import { DialogModal } from './Dialog';
import { Button } from './Button';
import type { Session } from '@/types';

function failureGuidance(code: string, expired: boolean) {
	const repair = (problem: string, action: string) => (expired ? problem : `${problem} ${action}`);
	switch (code) {
		case 'CAPTURE_UNSUPPORTED':
			return 'This runtime cannot save the session. Keep the sandbox for later or confirm Force stop to discard unsaved changes.';
		case 'SOURCE_MISSING':
			return repair(
				'The notebook source file is missing.',
				'Restore it in the session, then retry.',
			);
		case 'ARTIFACT_INVALID':
			return repair('A required notebook file is not a regular file.', 'Fix the file, then retry.');
		case 'ARTIFACT_TOO_LARGE':
			return repair(
				'A required save file exceeds the storage limit.',
				'Reduce its size, then retry.',
			);
		default:
			return 'Storage or runtime capture could not be confirmed. Retry when the service is available.';
	}
}

function StopChoice({ session, decide }: { session: Session; decide: typeof decideStop }) {
	const [confirmForce, setConfirmForce] = useState(false);
	const { data: users } = useUsersQuery([session.user_id]);
	const stop = session.stop!;
	const expired = session.status === 'expired';
	const running = session.can.attach && !expired && stop.runtime_state === 'running';

	return (
		<DialogModal
			isOpen
			onClose={() => decide('keep')}
			title={confirmForce ? 'Force stop this session?' : 'Changes could not be saved'}
			width="sm"
		>
			<div className="flex flex-col gap-4">
				<p className="text-sm text-muted-foreground">
					{confirmForce
						? 'Changes that have not reached durable storage may be permanently lost. Force stop shuts down the session without another save.'
						: expired
							? 'This editor expired before its changes could be saved. Its sandbox is retained.'
							: running
								? 'The session is still running. You can keep editing.'
								: 'The sandbox is retained for later recovery.'}
				</p>
				{session.user_id && (
					<p className="text-sm">
						Session started by{' '}
						<UserLabel user={users?.[session.user_id]} fallbackId={session.user_id} />
					</p>
				)}
				{session.last_durable_capture && (
					<p className="text-sm">
						Last durable save: {new Date(session.last_durable_capture.at).toLocaleString()}
					</p>
				)}
				{!confirmForce && stop.failure && (
					<p className="text-xs text-muted-foreground">
						{failureGuidance(stop.failure.code, expired)}
					</p>
				)}
				<div className="flex flex-wrap justify-end gap-2">
					<Button
						variant="ghost"
						onPress={() => (confirmForce ? setConfirmForce(false) : decide('keep'))}
					>
						{confirmForce ? 'Cancel' : running ? 'Keep running' : 'Leave session retained'}
					</Button>
					{!confirmForce && (
						<Button
							onPress={() => decide('retry')}
							isDisabled={stop.failure?.code === 'CAPTURE_UNSUPPORTED'}
						>
							Retry save
						</Button>
					)}
					{session.can.stop && (
						<Button
							variant="danger"
							onPress={() => (confirmForce ? decide('force') : setConfirmForce(true))}
						>
							{confirmForce ? 'Force stop and discard changes' : 'Force stop…'}
						</Button>
					)}
				</div>
			</div>
		</DialogModal>
	);
}

export function SessionStopDialog() {
	const request = useSyncExternalStore(subscribeStopDecision, currentStopDecision);
	return request ? (
		<StopChoice
			key={request.session.stop!.id}
			session={request.session}
			decide={(choice) => decideStop(choice, request)}
		/>
	) : null;
}
