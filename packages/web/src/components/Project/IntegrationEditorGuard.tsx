import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { UNSAFE_DataRouterContext, useBlocker } from 'react-router-dom';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';

const GuardContext = createContext<{
	setDirty: (dirty: boolean) => void;
	reset: () => void;
	requestLeave: (action: () => void) => void;
} | null>(null);

function DiscardDialog({ onDiscard, onCancel }: { onDiscard: () => void; onCancel: () => void }) {
	return (
		<ConfirmDialog
			isOpen
			title="Discard unsaved changes?"
			description="Your integration changes have not been saved."
			confirmLabel="Discard changes"
			onClose={onCancel}
			onConfirm={onDiscard}
		/>
	);
}

function RouteGuard({ onDiscard }: { onDiscard: () => void }) {
	const blocker = useBlocker(true);
	return blocker.state === 'blocked' ? (
		<DiscardDialog
			onCancel={() => blocker.reset()}
			onDiscard={() => {
				onDiscard();
				blocker.proceed();
			}}
		/>
	) : null;
}

export function IntegrationEditorGuard({ children }: { children: ReactNode }) {
	const [dirty, setDirty] = useState(false);
	const [leave, setLeave] = useState<(() => void) | null>(null);
	const dataRouter = useContext(UNSAFE_DataRouterContext);
	const reset = useCallback(() => {
		setDirty(false);
		setLeave(null);
	}, []);
	const requestLeave = useCallback(
		(action: () => void) => {
			if (dirty) setLeave(() => action);
			else action();
		},
		[dirty],
	);
	const guard = useMemo(() => ({ setDirty, reset, requestLeave }), [reset, requestLeave]);
	useEffect(() => {
		if (!dirty) return;
		const beforeUnload = (event: BeforeUnloadEvent) => {
			event.preventDefault();
		};
		window.addEventListener('beforeunload', beforeUnload);
		return () => window.removeEventListener('beforeunload', beforeUnload);
	}, [dirty]);
	return (
		<GuardContext value={guard}>
			{children}
			{dirty && dataRouter && <RouteGuard onDiscard={reset} />}
			{leave && (
				<DiscardDialog
					onCancel={() => setLeave(null)}
					onDiscard={() => {
						reset();
						leave();
					}}
				/>
			)}
		</GuardContext>
	);
}

export function useIntegrationGuard() {
	const guard = useContext(GuardContext);
	if (!guard) throw new Error('Integration editor requires its leave guard');
	return guard;
}

export function useIntegrationDirty(dirty: boolean) {
	const { setDirty } = useIntegrationGuard();
	useEffect(() => {
		setDirty(dirty);
		return () => setDirty(false);
	}, [dirty, setDirty]);
}
