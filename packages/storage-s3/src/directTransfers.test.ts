import { createHash } from 'node:crypto';
import {
	AbortMultipartUploadCommand,
	CompleteMultipartUploadCommand,
	CreateMultipartUploadCommand,
	ListPartsCommand,
	S3Client,
} from '@aws-sdk/client-s3';
import { DirectTransferError } from '@marimo-hub/core/ports/bucket';
import { afterEach, expect, it, vi } from 'vitest';
import { S3Storage } from './index';

const config = {
	bucket: 'files',
	region: 'us-east-1',
	credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
	directTransfers: true,
};
const key = 'workspace/α +#.bin';
const sha256 = 'ab'.repeat(32);
const checksum = Buffer.from(sha256, 'hex').toString('base64');
const part = { ETag: '"part"', Size: 3, PartNumber: 1, ChecksumSHA256: checksum };

function mockS3() {
	return vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(new Error('Unexpected S3 request'));
}

afterEach(() => vi.restoreAllMocks());

it('binds a short-lived download to one object version', async () => {
	const direct = new S3Storage(config).directTransfers!;
	const { url, headers } = await direct.download(key, 'old');
	expect(headers).toEqual({ 'if-match': '"old"' });
	const signed = new URL(url);
	expect(decodeURIComponent(signed.pathname)).toBe(`/${key}`);
	expect(signed.searchParams.get('X-Amz-SignedHeaders')).toBe('host;if-match');
	expect(Number(signed.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(120);
});

it('retries a throttled ListParts without replaying the signed upload', async () => {
	const send = mockS3()
		.mockImplementationOnce(async () => ({ UploadId: 'upload' }))
		.mockRejectedValueOnce({ name: 'SlowDown', $metadata: { httpStatusCode: 503 } })
		.mockImplementationOnce(async () => ({ Parts: [part] }))
		.mockImplementationOnce(async () => ({ ETag: '"new"' }));
	const transfer = vi.fn(async () => {});
	const direct = new S3Storage(config).directTransfers!;
	await expect(direct.upload(key, 3, sha256, 'old', transfer)).resolves.toMatchObject({
		etag: 'new',
	});
	expect(transfer).toHaveBeenCalledOnce();
	expect(send.mock.calls.map(([command]) => command.constructor)).toEqual([
		CreateMultipartUploadCommand,
		ListPartsCommand,
		ListPartsCommand,
		CompleteMultipartUploadCommand,
	]);
	expect(send.mock.calls[2][0].input).toEqual(send.mock.calls[1][0].input);
});

it.each(['old', undefined])(
	'only signs a single part, then publishes conditionally (%s)',
	async (etag) => {
		const send = mockS3()
			.mockImplementationOnce(async () => ({ UploadId: 'upload' }))
			.mockImplementationOnce(async () => ({ Parts: [part] }))
			.mockImplementationOnce(async () => ({ ETag: '"new"' }));
		const direct = new S3Storage(config).directTransfers!;
		const object = await direct.upload(key, 3, sha256, etag, async ({ url, headers }) => {
			expect(send).toHaveBeenCalledOnce();
			expect(send.mock.calls[0][0]).toBeInstanceOf(CreateMultipartUploadCommand);
			const signed = new URL(url);
			expect(decodeURIComponent(signed.pathname)).toBe(`/${key}`);
			expect(signed.searchParams.get('uploadId')).toBe('upload');
			expect(signed.searchParams.get('partNumber')).toBe('1');
			expect(signed.searchParams.get('X-Amz-SignedHeaders')).toBe(
				'content-length;host;x-amz-checksum-sha256',
			);
			expect(headers).toEqual({ 'x-amz-checksum-sha256': checksum, 'content-length': '3' });
		});
		expect(send.mock.calls[1][0]).toBeInstanceOf(ListPartsCommand);
		const complete = send.mock.calls[2][0];
		expect(complete).toBeInstanceOf(CompleteMultipartUploadCommand);
		expect(complete.input).toMatchObject({
			...(etag ? { IfMatch: '"old"' } : { IfNoneMatch: '*' }),
			Key: key,
			UploadId: 'upload',
			MultipartUpload: { Parts: [{ ETag: part.ETag, PartNumber: 1, ChecksumSHA256: checksum }] },
		});
		expect(object).toMatchObject({ key, etag: 'new', size: 3 });
	},
);

it.each([
	{ Parts: [] },
	{ Parts: [part, part] },
	{ Parts: [part], IsTruncated: true },
	{ Parts: [{ ...part, Size: 2 }] },
	{ Parts: [{ ...part, PartNumber: 2 }] },
	{ Parts: [{ ...part, ETag: undefined, ChecksumSHA256: undefined }] },
	{ Parts: [{ ...part, ChecksumSHA256: '' }] },
	{ Parts: [{ ...part, ChecksumSHA256: 'other' }] },
])('aborts without publishing an unverified part %#', async (result) => {
	const send = mockS3()
		.mockImplementationOnce(async () => ({ UploadId: 'upload' }))
		.mockImplementationOnce(async () => result)
		.mockImplementationOnce(async () => ({}));
	const replay = vi.fn();
	await expect(
		new S3Storage(config).directTransfers!.upload(key, 3, sha256, 'old', async () => {}, replay),
	).rejects.toThrow();
	expect(send.mock.calls[2][0]).toBeInstanceOf(AbortMultipartUploadCommand);
	expect(replay).not.toHaveBeenCalled();
});

it('does not retry a denied part listing through the controller', async () => {
	const send = mockS3()
		.mockImplementationOnce(async () => ({ UploadId: 'signed' }))
		.mockRejectedValueOnce({ $metadata: { httpStatusCode: 403 }, message: 'private-token' })
		.mockImplementationOnce(async () => ({}));
	const replay = vi.fn();
	await expect(
		new S3Storage(config).directTransfers!.upload(
			key,
			3,
			sha256,
			undefined,
			async () => {},
			replay,
		),
	).rejects.toMatchObject({
		operation: 'list_parts',
		status: 403,
		message: 'Direct transfer failed: list_parts',
	});
	expect(send.mock.calls[2][0]).toBeInstanceOf(AbortMultipartUploadCommand);
	expect(replay).not.toHaveBeenCalled();
});

it('aborts when the sender fails before verification', async () => {
	const send = mockS3()
		.mockImplementationOnce(async () => ({ UploadId: 'upload' }))
		.mockImplementationOnce(async () => ({}));
	await expect(
		new S3Storage(config).directTransfers!.upload(key, 3, sha256, 'old', async () => {
			throw Object.assign(new Error('private-token'), { status: 403 });
		}),
	).rejects.toMatchObject({
		operation: 'upload_part',
		status: 403,
		message: 'Direct transfer failed: upload_part',
	});
	expect(send.mock.calls[1][0]).toBeInstanceOf(AbortMultipartUploadCommand);
});

it('aborts a stale completion without retrying unconditionally', async () => {
	const send = mockS3()
		.mockImplementationOnce(async () => ({ UploadId: 'upload' }))
		.mockImplementationOnce(async () => ({ Parts: [part] }))
		.mockRejectedValueOnce({ name: 'PreconditionFailed' })
		.mockRejectedValueOnce(new Error('private-token'));
	await expect(
		new S3Storage(config).directTransfers!.upload(key, 3, sha256, 'old', async () => {}),
	).rejects.toMatchObject({
		message: 'S3 workspace object changed',
		code: 'PRECONDITION_FAILED',
		abortFailed: true,
	});
	expect(send).toHaveBeenCalledTimes(4);
	expect(send.mock.calls[3][0]).toBeInstanceOf(AbortMultipartUploadCommand);
});

it('refuses to expose a capability over plaintext HTTP', async () => {
	const store = new S3Storage({
		...config,
		endpoint: 'http://localhost:9000',
		forcePathStyle: true,
	});
	await expect(store.directTransfers!.download(key, 'old')).rejects.toMatchObject({
		operation: 'sign_download',
	});
});

it('reports a failed abort without hiding a missing checksum or exposing SDK messages', async () => {
	mockS3()
		.mockImplementationOnce(async () => ({ UploadId: 'upload' }))
		.mockImplementationOnce(async () => ({ Parts: [{ ...part, ChecksumSHA256: undefined }] }))
		.mockRejectedValueOnce(new Error('private-token'));
	const replay = vi.fn();
	await expect(
		new S3Storage(config).directTransfers!.upload(key, 3, sha256, 'old', async () => {}, replay),
	).rejects.toMatchObject({
		operation: 'missing_checksum',
		abortFailed: true,
		message: 'Direct transfer failed: missing_checksum',
	});
	expect(replay).not.toHaveBeenCalled();
});

it('reports a denied multipart request without the key or credentials', async () => {
	mockS3().mockRejectedValueOnce({
		name: 'private-token',
		$metadata: { httpStatusCode: 403 },
	});
	await expect(
		new S3Storage(config).directTransfers!.upload(key, 3, sha256, undefined, async () => {}),
	).rejects.toMatchObject({
		operation: 'create_multipart',
		status: 403,
		message: 'Direct transfer failed: create_multipart',
	});
});

const noSuchUpload = { name: 'NoSuchUpload', $metadata: { httpStatusCode: 404 } };
const signedUpload = () => mockS3().mockImplementationOnce(async () => ({ UploadId: 'signed' }));

function stageFallback(
	receipt?: string,
	stage: 'missing_checksum' | 'upload_part' = 'missing_checksum',
) {
	const send = signedUpload();
	if (stage === 'missing_checksum')
		send.mockImplementationOnce(async () => ({ Parts: [{ ...part, ChecksumSHA256: undefined }] }));
	return send
		.mockImplementationOnce(async () => ({}))
		.mockRejectedValueOnce(noSuchUpload)
		.mockImplementationOnce(async () => ({ UploadId: 'private' }))
		.mockImplementationOnce(async () => ({
			ETag: '"receipt"',
			ChecksumSHA256: receipt,
		}));
}

const digest = createHash('sha256').update('abc').digest();

function failedPut(error: unknown) {
	const replay = vi.fn(async function* () {
		yield Buffer.from('abc');
	});
	const pending = new S3Storage(config).directTransfers!.upload(
		key,
		3,
		digest.toString('hex'),
		undefined,
		async () => {
			throw error;
		},
		replay,
	);
	return { pending, replay };
}

it.each([
	'command_start',
	'stdin',
	'stdin_timeout',
	'dns',
	'connect',
	'tls',
	'body',
	'response',
] as const)('verifies abort before recovering a signed PUT failure (%s)', async (reason) => {
	const send = stageFallback(digest.toString('base64'), 'upload_part').mockImplementationOnce(
		async () => ({ ETag: '"published"' }),
	);
	const { pending, replay } = failedPut(
		new DirectTransferError('upload_part', undefined, false, reason),
	);
	await expect(pending).resolves.toMatchObject({ etag: 'published' });
	expect(send.mock.calls[1][0]).toBeInstanceOf(AbortMultipartUploadCommand);
	expect(send.mock.calls[2][0]).toBeInstanceOf(ListPartsCommand);
	expect(send.mock.calls[3][0]).toBeInstanceOf(CreateMultipartUploadCommand);
	for (const i of [1, 2])
		expect(send.mock.calls[i][0].input).toMatchObject({ Key: key, UploadId: 'signed' });
	expect(send.mock.calls.at(-1)?.[0].input).toMatchObject({
		UploadId: 'private',
		IfNoneMatch: '*',
	});
	expect(replay).toHaveBeenCalledOnce();
});

it.each([
	new DirectTransferError('upload_part', undefined, false, 'source'),
	new DirectTransferError('upload_part', undefined, false, 'receipt'),
	new DirectTransferError('upload_part', undefined, false, 'command'),
	new DirectTransferError('upload_part', 403, false, 'http'),
	new DirectTransferError('upload_part', 500, false, 'response'),
	new DirectTransferError('upload_part', undefined, true, 'response'),
	Object.assign(new Error('private-token'), { reason: 'connect' }),
])('does not replay ambiguous or denied uploads %#', async (error) => {
	const send = signedUpload().mockImplementationOnce(async () => ({}));
	const { pending, replay } = failedPut(error);
	await expect(pending).rejects.toMatchObject({
		operation: 'upload_part',
		message: 'Direct transfer failed: upload_part',
		abortFailed: error instanceof DirectTransferError && error.abortFailed,
	});
	expect(send.mock.calls[1][0]).toBeInstanceOf(AbortMultipartUploadCommand);
	expect(send).toHaveBeenCalledTimes(2);
	expect(replay).not.toHaveBeenCalled();
});

const lostResponse = new DirectTransferError('upload_part', undefined, false, 'response');

it.each([
	{ stage: 'abort', error: new Error('private-token') },
	{ stage: 'abort', error: { $metadata: { httpStatusCode: 404 } } },
	{ stage: 'verify', error: { $metadata: { httpStatusCode: 403 } } },
	{ stage: 'verify', error: { $metadata: { httpStatusCode: 404 } } },
	{
		stage: 'verify',
		error: { name: 'NoSuchUpload', $metadata: { httpStatusCode: 500 } },
		attempts: 2,
	},
	{ stage: 'verify', parts: [part] },
	{ stage: 'verify', parts: [] },
])('refuses recovery without a confirmed abort %#', async (result) => {
	const send = signedUpload();
	if (result.stage === 'verify') send.mockImplementationOnce(async () => ({}));
	if (result.error) send.mockRejectedValue(result.error);
	else send.mockImplementationOnce(async () => ({ Parts: result.parts }));
	const { pending, replay } = failedPut(lostResponse);
	await expect(pending).rejects.toMatchObject({
		operation: 'upload_part',
		reason: 'response',
		abortFailed: true,
	});
	const checks = result.stage === 'abort' ? 0 : (result.attempts ?? 1);
	expect(send).toHaveBeenCalledTimes(2 + checks);
	expect(replay).not.toHaveBeenCalled();
});

it('aborts again if the new upload ID is still signed', async () => {
	const send = signedUpload()
		.mockImplementationOnce(async () => ({}))
		.mockRejectedValueOnce(noSuchUpload)
		.mockImplementationOnce(async () => ({ UploadId: 'signed' }))
		.mockImplementationOnce(async () => ({}));
	const { pending, replay } = failedPut(lostResponse);
	await expect(pending).rejects.toMatchObject({ operation: 'create_multipart' });
	expect(send.mock.calls.at(-1)?.[0]).toBeInstanceOf(AbortMultipartUploadCommand);
	expect(replay).not.toHaveBeenCalled();
});

it.each([
	['ok', 'abc', undefined],
	['changed', 'xyz', 'checksum_mismatch'],
	['short', 'ab', 'checksum_mismatch'],
	['extra', 'abc', 'controller_upload'],
	['receipt', 'abc', 'controller_upload'],
	['cancelled', 'abc', 'controller_upload'],
] as const)(
	'checks the controller reread before publishing (%s)',
	async (mode, content, operation) => {
		const replayBody = Buffer.from(content);
		const send = stageFallback(
			mode === 'receipt' ? undefined : createHash('sha256').update(replayBody).digest('base64'),
		).mockImplementationOnce(async () => ({ ETag: '"published"' }));
		const replay = vi.fn(async function* () {
			yield replayBody;
			if (mode === 'extra') yield Buffer.from('x');
			if (mode === 'cancelled') throw new Error('cancelled');
		});
		const pending = new S3Storage(config).directTransfers!.upload(
			key,
			3,
			digest.toString('hex'),
			'old',
			async () => {},
			replay,
		);
		if (mode === 'ok') {
			await expect(pending).resolves.toMatchObject({ etag: 'published' });
			expect(send.mock.calls.at(-1)?.[0].input).toMatchObject({
				UploadId: 'private',
				IfMatch: '"old"',
				MultipartUpload: {
					Parts: [{ PartNumber: 1, ETag: '"receipt"', ChecksumSHA256: digest.toString('base64') }],
				},
			});
		} else {
			await expect(pending).rejects.toMatchObject({ operation });
			expect(
				send.mock.calls.some(([command]) => command instanceof CompleteMultipartUploadCommand),
			).toBe(false);
			const last = send.mock.calls.at(-1)?.[0];
			expect(last).toBeInstanceOf(AbortMultipartUploadCommand);
			expect(last?.input).toMatchObject({ UploadId: 'private' });
		}
		expect(send.mock.calls[2][0]).toBeInstanceOf(AbortMultipartUploadCommand);
	},
);

it.each([undefined, 'original'])(
	'preserves the write condition when a competing writer wins during fallback (%s)',
	async (etag) => {
		const bytes = Buffer.from('abc');
		const send = stageFallback(digest.toString('base64'))
			.mockRejectedValueOnce({ name: 'ConditionalRequestConflict' })
			.mockImplementationOnce(async () => ({}));
		const replay = vi.fn(async function* () {
			yield bytes;
		});
		await expect(
			new S3Storage(config).directTransfers!.upload(
				key,
				3,
				digest.toString('hex'),
				etag,
				async () => {},
				replay,
			),
		).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', abortFailed: false });
		expect(replay).toHaveBeenCalledOnce();
		const completions = send.mock.calls
			.map(([cmd]) => cmd)
			.filter((cmd) => cmd instanceof CompleteMultipartUploadCommand);
		expect(completions).toHaveLength(1);
		expect(completions[0].input).toMatchObject({
			UploadId: 'private',
			...(etag ? { IfMatch: '"original"' } : { IfNoneMatch: '*' }),
		});
		const aborted = send.mock.calls
			.map(([cmd]) => cmd)
			.filter((cmd) => cmd instanceof AbortMultipartUploadCommand);
		expect(aborted.map((cmd) => cmd.input.UploadId)).toEqual(['signed', 'private']);
	},
);
