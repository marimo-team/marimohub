const workerGlobal = globalThis as typeof globalThis & {
	__dirname?: string;
	__filename?: string;
};
workerGlobal.__filename = import.meta.filename;
workerGlobal.__dirname = import.meta.dirname;

await import('./workerHandler.ts');
