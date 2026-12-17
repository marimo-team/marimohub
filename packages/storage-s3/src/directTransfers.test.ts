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
	{ Parts: [{ ...part, ChecksumSHA256: 'other' }] },
])('aborts without publishing an unverified part %#', async (result) => {
	const send = vi
		.spyOn(S3Client.prototype, 'send')
		.mockImplementationOnce(async () => ({ UploadId: 'upload' }))
		.mockImplementationOnce(async () => result)
		.mockImplementationOnce(async () => ({}));
	await expect(
		new S3Storage(config).directTransfers!.upload(key, 3, sha256, 'old', async () => {}),
	).rejects.toThrow();
	expect(send.mock.calls[2][0]).toBeInstanceOf(AbortMultipartUploadCommand);
});

it('aborts when the sender fails before verification', async () => {
	const send = vi
		.spyOn(S3Client.prototype, 'send')
		.mockImplementationOnce(async () => ({ UploadId: 'upload' }))
		.mockImplementationOnce(async () => ({}));
	await expect(
		new S3Storage(config).directTransfers!.upload(key, 3, sha256, 'old', async () => {
			throw new Error('expired');
		}),
	).rejects.toThrow('expired');
	expect(send.mock.calls[1][0]).toBeInstanceOf(AbortMultipartUploadCommand);
});

it('aborts a stale completion without retrying unconditionally', async () => {
	const send = vi
		.spyOn(S3Client.prototype, 'send')
		.mockImplementationOnce(async () => ({ UploadId: 'upload' }))
		.mockImplementationOnce(async () => ({ Parts: [part] }))
		.mockRejectedValueOnce({ name: 'PreconditionFailed' })
		.mockImplementationOnce(async () => ({}));
	await expect(
		new S3Storage(config).directTransfers!.upload(key, 3, sha256, 'old', async () => {}),
	).rejects.toThrow('S3 workspace object changed');
	expect(send).toHaveBeenCalledTimes(4);
	expect(send.mock.calls[3][0]).toBeInstanceOf(AbortMultipartUploadCommand);
});

it('refuses to expose a capability over plaintext HTTP', async () => {
	const store = new S3Storage({
		...config,
		endpoint: 'http://localhost:9000',
		forcePathStyle: true,
	});
	await expect(store.directTransfers!.download(key, 'old')).rejects.toThrow('Cannot safely sign');
});
