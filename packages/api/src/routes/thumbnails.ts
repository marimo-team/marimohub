import { bodyLimit } from 'hono/body-limit';
import { all } from 'better-all';
import { createRoute, z } from '@hono/zod-openapi';
import type { Context, MiddlewareHandler } from 'hono';
import {
	ThumbnailMetadataSchema,
	THUMBNAIL_MAX_BYTES,
	NotFoundError,
	ValidationError,
} from '@marimo-hub/core';
import type { ProjectId, NotebookId } from '@marimo-hub/core';
import type { HonoEnv } from '../context';
import {
	assertProjectRole,
	assertProjectVisible,
	commonErrors,
	createApp,
	errorResponses,
	etagFor,
	fail,
	jsonContent,
	loadAuthorizedNotebookMeta,
	loadVisibleProject,
	NotebookIdParam,
	ProjectIdParam,
} from '../shared';

const app = createApp();

const thumbnailPath = '/projects/{pid}/notebooks/{nid}/thumbnail';
const thumbnailResponse = jsonContent(
	z.object({ success: z.literal(true), data: ThumbnailMetadataSchema }),
	'Thumbnail metadata',
);
const thumbnailErrors = { ...commonErrors(), ...errorResponses(404, 413) };

app.openapi(
	createRoute({
		method: 'get',
		path: '/projects/{pid}/thumbnails',
		operationId: 'projects.thumbnails',
		tags: ['Projects'],
		summary: 'List visible notebook thumbnails',
		request: { params: ProjectIdParam },
		responses: {
			200: jsonContent(
				z.object({ success: z.literal(true), data: z.record(z.string(), ThumbnailMetadataSchema) }),
				'Thumbnail metadata by notebook ID',
			),
			...commonErrors(),
			...errorResponses(404),
		},
	}),
	async (c) => {
		const deps = c.get('deps');
		const { notebooks, projects } = deps.services;
		const user = c.get('user');
		const { pid } = c.req.valid('param');
		await assertProjectVisible(projects, pid, user, deps);
		const visible = await notebooks.listNotebooks(pid, {
			subject: user,
			policy: deps.policy,
			resourceSecurity: deps.resourceSecurity,
		});
		const data: Record<string, z.infer<typeof ThumbnailMetadataSchema>> = {};
		for (let offset = 0; offset < visible.length; offset += 32) {
			Object.assign(
				data,
				await all(
					Object.fromEntries(
						visible
							.slice(offset, offset + 32)
							.map((notebook) => [
								notebook.id,
								() => notebooks.thumbnails.metadata(pid, notebook.id),
							]),
					),
				),
			);
		}
		return c.json({ success: true as const, data }, 200);
	},
);

async function authorizeThumbnail(
	c: Context<HonoEnv>,
	pid: ProjectId,
	nid: NotebookId,
	write = false,
) {
	const deps = c.get('deps');
	const user = c.get('user');
	const project = write
		? await assertProjectRole(deps.services.projects, pid, user, 'notebook.write', deps)
		: await loadVisibleProject(deps.services.projects, pid, user, deps);
	await loadAuthorizedNotebookMeta(
		deps,
		project,
		nid,
		user,
		write ? 'notebook.write' : 'project.read',
	);
	return deps.services.notebooks.thumbnails;
}

app.openapi(
	createRoute({
		method: 'get',
		path: thumbnailPath,
		operationId: 'notebooks.thumbnail',
		tags: ['Notebooks'],
		summary: 'Get thumbnail metadata',
		request: { params: NotebookIdParam },
		responses: { 200: thumbnailResponse, ...thumbnailErrors },
	}),
	async (c) => {
		const { pid, nid } = c.req.valid('param');
		const thumbnails = await authorizeThumbnail(c, pid, nid);
		return c.json({ success: true as const, data: await thumbnails.metadata(pid, nid) }, 200);
	},
);
app.openapi(
	createRoute({
		method: 'get',
		path: `${thumbnailPath}/image`,
		operationId: 'notebooks.thumbnail.image',
		tags: ['Notebooks'],
		summary: 'Read the selected thumbnail',
		request: {
			params: NotebookIdParam,
			query: z.object({
				r: z.string().optional().describe('Current thumbnail revision for private caching'),
			}),
		},
		responses: {
			200: {
				description: 'PNG thumbnail',
				content: { 'image/png': { schema: z.string().openapi({ format: 'binary' }) } },
			},
			304: { description: 'Not modified' },
			...thumbnailErrors,
		},
	}),
	async (c) => {
		const { pid, nid } = c.req.valid('param');
		const thumbnails = await authorizeThumbnail(c, pid, nid);
		const selected = await thumbnails.imageWithRevision(pid, nid);
		if (!selected) throw new NotFoundError('No thumbnail');
		const { image, revision } = selected;
		const etag = etagFor(image.etag);
		c.header(
			'Cache-Control',
			c.req.valid('query').r === revision ? 'private, max-age=86400' : 'private, no-cache',
		);
		c.header('ETag', etag);
		c.header('X-Content-Type-Options', 'nosniff');
		const validators = c.req.header('If-None-Match');
		if (
			validators?.trim() === '*' ||
			validators?.match(/(?:W\/)?"[^"]*"/g)?.some((tag) => tag.replace(/^W\//, '') === etag)
		)
			return c.body(null, 304);
		c.header('Content-Type', 'image/png');
		return c.body(new Uint8Array(await image.bytes()), 200);
	},
);
const limitThumbnailBody: MiddlewareHandler<HonoEnv> = bodyLimit({
	maxSize: THUMBNAIL_MAX_BYTES,
	onError: (c) => fail(c, 'PAYLOAD_TOO_LARGE', 'Thumbnail exceeds 3 MB', 413),
});
app.openapi(
	createRoute({
		method: 'put',
		path: thumbnailPath,
		operationId: 'notebooks.thumbnail.set',
		tags: ['Notebooks'],
		summary: 'Upload a custom cropped thumbnail',
		middleware: [limitThumbnailBody] as const,
		request: {
			params: NotebookIdParam,
			body: {
				required: true,
				content: { 'image/png': { schema: z.string().openapi({ format: 'binary' }) } },
			},
		},
		responses: { 200: thumbnailResponse, ...thumbnailErrors },
	}),
	async (c) => {
		const { pid, nid } = c.req.valid('param');
		const thumbnails = await authorizeThumbnail(c, pid, nid, true);
		if (c.req.header('Content-Type')?.split(';')[0] !== 'image/png')
			throw new ValidationError('Upload a PNG image');
		const bytes = new Uint8Array(await c.req.arrayBuffer());
		return c.json(
			{ success: true as const, data: await thumbnails.setCustom(pid, nid, bytes) },
			200,
		);
	},
);
app.openapi(
	createRoute({
		method: 'delete',
		path: thumbnailPath,
		operationId: 'notebooks.thumbnail.remove',
		tags: ['Notebooks'],
		summary: 'Remove the custom thumbnail',
		request: { params: NotebookIdParam },
		responses: { 200: thumbnailResponse, ...thumbnailErrors },
	}),
	async (c) => {
		const { pid, nid } = c.req.valid('param');
		const thumbnails = await authorizeThumbnail(c, pid, nid, true);
		return c.json({ success: true as const, data: await thumbnails.removeCustom(pid, nid) }, 200);
	},
);

export default app;
