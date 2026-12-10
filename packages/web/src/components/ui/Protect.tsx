import type { ReactNode } from 'react';

export function Protect({ can, children }: { can: boolean; children: ReactNode }) {
	return can ? children : null;
}
