import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '@/lib/errors';

export function useS3Request<T>(onResult: (result?: T) => void) {
	const active = useRef<AbortController>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState('');
	useEffect(() => () => active.current?.abort(), []);

	function cancel() {
		active.current?.abort();
		setPending(false);
	}

	async function run(request: (signal: AbortSignal) => Promise<T>) {
		active.current?.abort();
		const controller = new AbortController();
		active.current = controller;
		setPending(true);
		setError('');
		onResult();
		try {
			const result = await request(controller.signal);
			if (!controller.signal.aborted) onResult(result);
		} catch (cause) {
			if (!controller.signal.aborted) setError(errorMessage(cause));
		}
		if (!controller.signal.aborted) setPending(false);
	}
	return { run, cancel, pending, error, setError };
}
