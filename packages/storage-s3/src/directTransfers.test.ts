import { createHash } from 'node:crypto';
import {
	AbortMultipartUploadCommand,
	CompleteMultipartUploadCommand,
	CreateMultipartUploadCommand,
	ListPartsCommand,
	S3Client,
} from '@aws-sdk/client-s3';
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

it.each(['old', undefined])(
	'only signs a single part, then publishes conditionally (%s)',
	async (etag) => {
		const send = vi
			.spyOn(S3Client.prototype, 'send')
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
	const send = vi
		.spyOn(S3Client.prototype, 'send')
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
	const send = vi
		.spyOn(S3Client.prototype, 'send')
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
	const send = vi
		.spyOn(S3Client.prototype, 'send')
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
	const send = vi
		.spyOn(S3Client.prototype, 'send')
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
	vi.spyOn(S3Client.prototype, 'send')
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
	vi.spyOn(S3Client.prototype, 'send').mockRejectedValueOnce({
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

function stageFallback(receipt?: string) {
	return vi
		.spyOn(S3Client.prototype, 'send')
		.mockImplementationOnce(async () => ({ UploadId: 'signed' }))
		.mockImplementationOnce(async () => ({ Parts: [{ ...part, ChecksumSHA256: undefined }] }))
		.mockImplementationOnce(async () => ({}))
		.mockImplementationOnce(async () => ({ UploadId: 'private' }))
		.mockImplementationOnce(async () => ({
			ETag: '"receipt"',
			ChecksumSHA256: receipt,
		}));
}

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
		const digest = createHash('sha256').update('abc').digest();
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
			expect(send.mock.calls[5][0].input).toMatchObject({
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
		const digest = createHash('sha256').update(bytes).digest();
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
