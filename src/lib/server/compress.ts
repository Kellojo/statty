import type { Handle } from '@sveltejs/kit';

/** Text worth compressing. Event streams are left alone: gzip would hold events back. */
const COMPRESSIBLE = /^(text\/(?!event-stream)|application\/(json|javascript|xml|manifest\+json))/;

/**
 * Gzips pages and API answers. adapter-node only serves pre-compressed build assets, so
 * without this a status page with many monitors goes out as several hundred kB of HTML,
 * which is slow on poor connections when no reverse proxy compresses it.
 */
export const compressHandle: Handle = async ({ event, resolve }) => {
	const response = await resolve(event);
	const type = response.headers.get('content-type') ?? '';
	if (
		!response.body ||
		event.request.method === 'HEAD' ||
		response.headers.has('content-encoding') ||
		!COMPRESSIBLE.test(type) ||
		!/\bgzip\b/.test(event.request.headers.get('accept-encoding') ?? '')
	) {
		return response;
	}
	const headers = new Headers(response.headers);
	headers.set('content-encoding', 'gzip');
	headers.delete('content-length');
	headers.append('vary', 'Accept-Encoding');
	return new Response(response.body.pipeThrough(new CompressionStream('gzip')), {
		status: response.status,
		statusText: response.statusText,
		headers
	});
};
