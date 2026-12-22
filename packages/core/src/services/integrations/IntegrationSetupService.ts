import { z } from 'zod';
import {
	ConflictError,
	ForbiddenError,
	NotFoundError,
	ResourceExhaustedError,
	ValidationError,
} from '../../errors';
import { IntegrationId } from '../../ids';
import type { ProjectId, UserId } from '../../ids';
import { logOperationalError } from '../../operationalLog';
import { paths } from '../../paths';
import type { Bucket } from '../../ports/bucket';
import { readStored } from '../../schema';
import { withCasRetry } from '../catalog/cas';

const TTL = 15 * 60_000;
const MAX_REQUESTS = 32;
const SetupDestination = z.enum(['data', 'chat', 'mcp']);
export const IntegrationSetupRequestSchema = z.object({
	request_id: z.uuid(),
	kind: z.string().min(1),
	destination: SetupDestination,
	expires_at: z.iso.datetime(),
	status: z.enum(['pending', 'saving', 'completed', 'unconfirmed']),
	integration_id: z.string().regex(IntegrationId.regex).optional(),
});
type SetupRequest = z.infer<typeof IntegrationSetupRequestSchema>;
export const IntegrationSetupRecordSchema = z.object({
	schema_version: z.literal(1),
	requests: z.array(IntegrationSetupRequestSchema).max(MAX_REQUESTS),
});

export class IntegrationSetupService {
	private readonly key: string;

	constructor(
		private readonly bucket: Bucket,
		pid: ProjectId,
		actor: UserId,
	) {
		this.key = paths.integrationSetup(pid, actor);
	}

	private async read() {
		const object = await this.bucket.get(this.key);
		const record = object && (await readStored(IntegrationSetupRecordSchema, object, this.key));
		const now = Date.now();
		// Another tab can prune while publication is in flight or its outcome is still unknown.
		const requests =
			record?.requests.filter(({ status, expires_at }) => {
				const grace = status === 'saving' || status === 'unconfirmed' ? TTL : 0;
				return Date.parse(expires_at) + grace > now;
			}) ?? [];
		return { object, requests };
	}

	private mutate(update: (requests: SetupRequest[]) => SetupRequest) {
		return withCasRetry(this.bucket, async (cas) => {
			const { object, requests } = await this.read();
			const result = update(requests);
			await cas.put(
				this.key,
				JSON.stringify({ schema_version: 1, requests }),
				object ? { onlyIfEtagMatches: object.etag } : { onlyIfNotExists: true },
			);
			return result;
		});
	}

	private update(id: string, apply: (request: SetupRequest) => void) {
		return this.mutate((requests) => {
			const request = find(requests, id);
			apply(request);
			return request;
		});
	}

	start(kind: string, destination: SetupRequest['destination']) {
		return this.mutate((requests) => {
			if (requests.length >= MAX_REQUESTS)
				throw new ResourceExhaustedError('Too many setup requests. Try again later.');
			const request = IntegrationSetupRequestSchema.parse({
				request_id: crypto.randomUUID(),
				kind,
				destination,
				expires_at: new Date(Date.now() + TTL).toISOString(),
				status: 'pending',
			});
			requests.push(request);
			return request;
		});
	}

	async get(
		id: string,
		published?: (candidate: IntegrationId) => Promise<boolean>,
	): Promise<SetupRequest> {
		const request = find((await this.read()).requests, id);
		if (request.status === 'completed' || !request.integration_id) return request;
		// A lost receipt leaves a staged ID. Only the integration head proves publication.
		if (await published?.(IntegrationId.parse(request.integration_id)))
			return { ...request, status: 'completed' };
		delete request.integration_id;
		return request;
	}

	async save(
		id: string,
		create: (
			kind: string,
			markPublishing: (candidate: IntegrationId) => Promise<void>,
		) => Promise<IntegrationId>,
	) {
		const claim = await this.update(id, (request) => {
			if (request.status !== 'pending') throw new ConflictError('Setup already submitted.');
			request.status = 'saving';
		});
		let publishing = false;
		let integrationId: IntegrationId;
		try {
			integrationId = await create(claim.kind, async (candidate) => {
				publishing = true;
				await this.update(id, (request) => {
					request.integration_id = candidate;
				});
			});
		} catch (error) {
			const retryable =
				!publishing &&
				(error instanceof ValidationError || error instanceof ResourceExhaustedError);
			await this.update(id, (request) => {
				request.status = retryable ? 'pending' : 'unconfirmed';
			});
			if (error instanceof ForbiddenError)
				throw new ForbiddenError('Connection setup access lost.');
			if (error instanceof NotFoundError) throw new NotFoundError('Connection setup unavailable.');
			if (retryable && error instanceof ResourceExhaustedError)
				throw new ResourceExhaustedError('Project integration limit reached.');
			if (retryable) throw new ValidationError('Check the connection name and configuration.');
			throw new ConflictError(
				'Could not confirm creation. Check project integrations before starting again.',
			);
		}
		const completed: SetupRequest = {
			...claim,
			status: 'completed',
			integration_id: integrationId,
			expires_at: new Date(Date.now() + TTL).toISOString(),
		};
		// Retry the receipt alone. The saving claim still prevents duplicate creation.
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				return await this.update(id, (request) => Object.assign(request, completed));
			} catch (error) {
				if (attempt === 2)
					logOperationalError(
						'integration_setup_receipt_failed',
						{ integration_id: integrationId },
						error,
					);
			}
		}
		return completed;
	}
}

function find(requests: SetupRequest[], id: string) {
	const request = requests.find((item) => item.request_id === id);
	if (!request) throw new NotFoundError('Setup request unavailable or expired.');
	return request;
}
