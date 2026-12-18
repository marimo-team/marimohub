import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
const root = resolve(process.argv[2] ?? 'dist/browser-runtime');
const port = Number(process.env.WASM_PORT ?? 8771);
const mime = {
	'.html': 'text/html',
	'.js': 'text/javascript',
	'.css': 'text/css',
	'.json': 'application/json',
	'.wasm': 'application/wasm',
	'.png': 'image/png',
	'.svg': 'image/svg+xml',
	'.woff2': 'font/woff2',
	'.ico': 'image/x-icon',
};
async function respond(request, response) {
	try {
		const pathname = new URL(request.url, 'http://localhost').pathname;
		const path = resolve(
			root,
			`.${decodeURIComponent(pathname === '/' ? '/index.html' : pathname)}`,
		);
		if (!path.startsWith(root + sep)) throw new Error('Invalid path');
		const content = await readFile(path);
		response.writeHead(200, {
			'Content-Type': mime[extname(path)] ?? 'application/octet-stream',
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
		});
		response.end(content);
	} catch {
		response.writeHead(404);
		response.end('Not found');
	}
}
createServer((request, response) => {
	void respond(request, response);
}).listen(port, '127.0.0.1', () => console.log(`Browser runtime: http://127.0.0.1:${port}/`));
