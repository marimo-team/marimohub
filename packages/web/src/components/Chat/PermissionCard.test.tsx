import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationPermission } from '@/api/conversations';
import { PermissionCard } from './PermissionCard';

const permission: ConversationPermission = {
	id: 'request',
	tool_call_id: 'call-1',
	kind: 'tool',
	action: 'Run code in a notebook session',
	details: [
		{ label: 'Notebook', value: 'Sales' },
		{ label: 'Code', value: 'import marimo as mo\nmo.md("hi")' },
	],
	scope: { key: 'tool:execute_code', label: 'running code in this project' },
	can_remember: false,
	status: 'open',
	expires_at: '2099-01-01T00:00:00Z',
};

describe('PermissionCard', () => {
	it('shows multi-line code in full, hides "always" for non-rememberable actions, and sends one decision', () => {
		const onDecide = vi.fn(() => new Promise<{ accepted: boolean }>(() => {}));
		render(<PermissionCard permission={permission} onDecide={onDecide} />);
		expect(screen.getByText(/mo\.md\("hi"\)/)).toBeInTheDocument();
		expect(screen.getAllByRole('button')).toHaveLength(2);
		expect(screen.queryByRole('button', { name: /Always allow/ })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
		fireEvent.click(screen.getByRole('button', { name: 'Do not allow' }));
		expect(onDecide).toHaveBeenCalledExactlyOnceWith('request', {
			type: 'tool',
			decision: 'allow',
		});
		for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
		expect(screen.getByRole('status')).toHaveTextContent('Sending…');
	});

	it('offers "always" only when the action can be remembered', () => {
		render(
			<PermissionCard
				permission={{ ...permission, can_remember: true }}
				onDecide={vi.fn(async () => ({ accepted: true }))}
			/>,
		);
		expect(
			screen.getByRole('button', { name: 'Always allow running code in this project' }),
		).toBeEnabled();
	});

	it.each([
		['allowed', 'Allowed once'],
		['remembered', 'Always allowed for running code in this project'],
		['denied', 'Not allowed'],
		['expired', 'No answer in time. Chat continued without it.'],
		['cancelled', 'Stopped'],
		['unavailable', 'This client cannot ask for permission.'],
	] as const)('renders the %s outcome on one line', (status, text) => {
		render(<PermissionCard permission={{ ...permission, status }} />);
		expect(screen.getByRole('status')).toHaveTextContent(text);
		expect(screen.queryByRole('button')).not.toBeInTheDocument();
		// Settled cards show only the first line of long details.
		expect(screen.getByText(/Code: import marimo as mo$/)).toBeInTheDocument();
	});

	it('lets the user retry after a decision request fails', async () => {
		const onDecide = vi
			.fn<() => Promise<{ accepted: boolean }>>()
			.mockRejectedValueOnce(new Error('Offline'))
			.mockResolvedValueOnce({ accepted: true });
		render(<PermissionCard permission={permission} onDecide={onDecide} />);
		fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
		expect(await screen.findByRole('alert')).toHaveTextContent('could not be sent');
		expect(screen.getByRole('button', { name: 'Allow once' })).toBeEnabled();
		fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
		expect(onDecide).toHaveBeenCalledTimes(2);
		expect(screen.queryByRole('alert')).not.toBeInTheDocument();
	});

	it('closes a stale request when the server rejects the decision', async () => {
		const onDecide = vi.fn(async () => ({ accepted: false }));
		render(<PermissionCard permission={permission} onDecide={onDecide} />);
		fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
		expect(await screen.findByText('This permission request is closed.')).toBeInTheDocument();
		expect(screen.queryByRole('button')).not.toBeInTheDocument();
	});

	it('disables decisions when the client has no decision handler', () => {
		render(<PermissionCard permission={permission} />);
		for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
	});
});

const skillReview = {
	review_id: 'v1',
	source_name: 'Team guides',
	integration_id: 'intg-1234567890abcdef',
	skill_name: 'review',
	expected_revision: '3',
	reason: '[click me](javascript:alert(1))',
	previous_content: `${'a'.repeat(65000)} BEFORE`,
	content: `<img src=x onerror="alert(1)">${'b'.repeat(65000)} AFTER`,
};
const skillCard = {
	...permission,
	kind: 'skill_update',
	skill_review: skillReview,
	can_remember: true,
};

it('shows both complete untrusted files as text and only approves the reviewed proposal', () => {
	const onDecide = vi.fn(async () => ({ accepted: true }));
	const { container } = render(<PermissionCard permission={skillCard} onDecide={onDecide} />);
	const diff = screen.getByRole('region', { name: 'Skill diff' });
	expect(diff.textContent).toContain(skillReview.content);
	expect(diff.textContent).toContain(skillReview.previous_content);
	expect(screen.getByText(skillReview.reason)).toBeInTheDocument();
	expect(container.querySelector('img,a,script')).toBeNull();
	expect(screen.queryByText(/always allow/i)).toBeNull();
	fireEvent.click(screen.getByRole('button', { name: 'Approve update' }));
	expect(onDecide).toHaveBeenCalledExactlyOnceWith('request', {
		type: 'skill_update',
		decision: 'approve',
		review_id: 'v1',
	});
});

it('submits an edit for a new review and requires a separate approval', async () => {
	const onDecide = vi.fn(async () => ({ accepted: true }));
	const { rerender } = render(<PermissionCard permission={skillCard} onDecide={onDecide} />);
	fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
	expect(screen.queryByRole('button', { name: 'Approve update' })).toBeNull();
	const content = 'Revised by the user\n';
	fireEvent.change(screen.getByRole('textbox'), { target: { value: content } });
	fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
	expect(onDecide).toHaveBeenCalledExactlyOnceWith('request', {
		type: 'skill_update',
		decision: 'edit',
		review_id: 'v1',
		content,
	});
	rerender(
		<PermissionCard
			permission={{ ...skillCard, skill_review: { ...skillReview, review_id: 'v2', content } }}
			onDecide={onDecide}
		/>,
	);
	expect(screen.getByRole('region', { name: 'Skill diff' }).textContent).toContain(content);
	fireEvent.click(screen.getByRole('button', { name: 'Approve update' }));
	expect(onDecide).toHaveBeenLastCalledWith('request', {
		type: 'skill_update',
		decision: 'approve',
		review_id: 'v2',
	});
});

it('distinguishes literal escapes from bidi controls and retains CRLF during edits', () => {
	const onDecide = vi.fn(async () => ({ accepted: true }));
	const review = { ...skillReview, previous_content: '\\u{202e}\r\n', content: '\u202e\r\n' };
	render(
		<PermissionCard permission={{ ...skillCard, skill_review: review }} onDecide={onDecide} />,
	);
	const diff = screen.getByRole('region', { name: 'Skill diff' });
	expect(diff.textContent).not.toContain('\u202e');
	expect(diff.textContent).toContain('\\u{5c}u{202e}');
	expect(diff.textContent).toContain('\\u{202e}');
	fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
	const edit = screen.getByRole('textbox');
	const submit = screen.getByRole('button', { name: 'Review changes' });
	for (const value of ['  ', 'é'.repeat(32769), review.previous_content]) {
		fireEvent.change(edit, { target: { value } });
		expect(submit).toBeDisabled();
	}
	fireEvent.change(edit, { target: { value: 'first\nsecond\n' } });
	fireEvent.click(submit);
	expect(onDecide).toHaveBeenCalledExactlyOnceWith('request', {
		type: 'skill_update',
		decision: 'edit',
		review_id: 'v1',
		content: 'first\r\nsecond\r\n',
	});
});

it('falls back to both complete files when line comparison exceeds the work limit', () => {
	const previous_content = 'one\n'.repeat(9000);
	const content = 'two\n'.repeat(9000);
	render(
		<PermissionCard
			permission={{ ...skillCard, skill_review: { ...skillReview, previous_content, content } }}
		/>,
	);
	const diff = screen.getByRole('region', { name: 'Skill diff' });
	expect(diff.textContent).toContain(previous_content);
	expect(diff.textContent).toContain(content);
});
