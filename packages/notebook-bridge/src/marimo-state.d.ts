// The runtime build maps marimo's pinned editor exports to this module.
type Atom<T> = { init: T };
export const store: {
	get<T>(atom: Atom<T>): T;
	sub(atom: Atom<unknown>, listener: () => void): () => void;
};
export const notebook: Atom<unknown>;
export function getCellConfigs(state: unknown): unknown[];
export function getSerializedLayout(): { type: string; data: unknown } | null;
export function orderedCells(
	state: unknown,
): { id: string; code: string; name: string; config: unknown }[];
export const layout: Atom<{ selectedLayout: string; layoutData: unknown }>;
export const appConfig: Atom<Record<string, unknown>>;
export const lastSaved: Atom<unknown>;
export function equal(a: unknown, b: unknown): boolean;
