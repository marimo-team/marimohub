import { createBirpc } from 'birpc';

export function createPortRpc<Remote extends object, Local extends object>(
	port: MessagePort,
	handlers: Local,
	wire: {
		timeout: number;
		encode?: (packet: unknown) => unknown;
		decode: (data: unknown) => unknown;
	},
) {
	let listener: ((event: MessageEvent) => void) | undefined;
	const rpc = createBirpc<Remote, Local>(handlers, {
		timeout: wire.timeout,
		post: (packet: unknown) => port.postMessage(wire.encode ? wire.encode(packet) : packet),
		on(receive) {
			listener = (event) => {
				const packet = wire.decode(event.data);
				if (packet) receive(packet);
			};
			port.addEventListener('message', listener);
			port.start();
		},
		off() {
			if (listener) port.removeEventListener('message', listener);
		},
	});
	return {
		rpc,
		dispose(error?: Error) {
			rpc.$close(error);
			port.close();
		},
	};
}
