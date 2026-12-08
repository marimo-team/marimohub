import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { setupUser } from '@/test/render';
import type { Session } from '@/types';
import { SessionStopDialog } from './SessionStopDialog';

const mocked = vi.hoisted(() => ({ decision: vi.fn(), current: undefined as unknown }));
vi.mock('@/api/hooks', () => ({
	useUsersQuery: () => ({ data: { user_alice: { name: 'Alice' } } }),
}));
vi.mock('@/api/sessionStop', () => ({
	currentStopDecision: () => mocked.current,
	subscribeStopDecision: () => () => {},
	decideStop: mocked.decision,
}));
afterEach(() => {
	mocked.decision.mockReset();
});

function setup(
	code = 'SOURCE_UNAVAILABLE',
	retryable = true,
	status: Session['status'] = 'running',
) {
	mocked.current = {
		session: {
			can: { stop: true, attach: true },
			user_id: 'user_alice',
			status,
			stop: {
				id: 'attempt',
				outcome: 'retained',
				runtime_state: 'running',
				failure: { code, retryable },
			},
			last_durable_capture: { at: '2026-01-01T00:00:00Z', version_id: 'v' },
		} as Session,
	};
	render(<SessionStopDialog />);
	return setupUser();
}

describe('stop failure dialog', () => {
	it('requires a separate destructive confirmation before force', async () => {
		const user = setup();
		await user.click(screen.getByRole('button', { name: 'Force stop…' }));
		expect(mocked.decision).not.toHaveBeenCalled();
		expect(screen.getByText('Alice')).toBeInTheDocument();
		expect(screen.getByText(/Last durable save/)).toBeInTheDocument();
		expect(screen.getByText(/permanently lost/)).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Force stop and discard changes' }));
		expect(mocked.decision).toHaveBeenCalledWith('force', mocked.current);
	});

	it('keeps the runtime without another stop request', async () => {
		const user = setup();
		await user.click(screen.getByRole('button', { name: 'Keep running' }));
		expect(mocked.decision).toHaveBeenCalledWith('keep', mocked.current);
	});

	it.each(['CAPTURE_UNSUPPORTED', 'SOURCE_MISSING', 'ARTIFACT_INVALID', 'ARTIFACT_TOO_LARGE'])(
		'offers reachable recovery actions after expiry for %s',
		(code) => {
			setup(code, false, 'expired');
			expect(screen.getByRole('button', { name: 'Leave session retained' })).toBeEnabled();
			expect(
				screen.queryByText(/restore it in the session|fix the file|reduce its size|retry saving/i),
			).toBeNull();
			if (code === 'CAPTURE_UNSUPPORTED')
				expect(screen.getByRole('button', { name: 'Retry save' })).toBeDisabled();
		},
	);
	it('allows deliberate retry after repairing a missing source', async () => {
		const user = setup('SOURCE_MISSING', false);
		expect(screen.getByText(/Restore it in the session/)).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Retry save' }));
		expect(mocked.decision).toHaveBeenCalledWith('retry', mocked.current);
	});
	it('allows retry after replacing a non-regular artifact with a regular file', async () => {
		const user = setup('ARTIFACT_INVALID', false);
		expect(screen.getByText(/not a regular file/)).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Retry save' }));
		expect(mocked.decision).toHaveBeenCalledWith('retry', mocked.current);
	});
});
