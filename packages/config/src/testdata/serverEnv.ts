const sandboxEnv = {
	MARIMOHUB_PERSIST_WORKSPACE: 'source',
	MARIMOHUB_COMPUTE_BACKEND: 'none',
};

export const memoryEnv = {
	...sandboxEnv,
	MARIMOHUB_STORAGE_BACKEND: 'memory',
	MARIMOHUB_ALLOW_EPHEMERAL_STORAGE: 'true',
};

export const devEnv = { ...memoryEnv, MARIMOHUB_AUTH_BACKEND: 'dev' };

export const libraryEnv = {
	...sandboxEnv,
	MARIMOHUB_AUTH_BACKEND: 'dev',
	MARIMOHUB_STORAGE_BACKEND: 'library',
};

export const s3Env = {
	...sandboxEnv,
	MARIMOHUB_AUTH_BACKEND: 'dev',
	MARIMOHUB_STORAGE_S3_BUCKET: 'test',
};
