/** Omission preserves the stored field. An explicit null clears it. */
export function patchField<T>(current: T | undefined, update: T | null | undefined): T | undefined {
	return update === null ? undefined : (update ?? current);
}
