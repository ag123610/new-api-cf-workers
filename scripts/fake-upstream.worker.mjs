/**
 * The fake upstream, deployed as its own Worker so the *live* deployment can be
 * exercised end to end. Cloudflare cannot reach 127.0.0.1, so the local
 * fake-upstream server is unusable against a deployed Worker.
 *
 * Protocol behaviour lives in scripts/lib/fake-protocol.mjs and is shared with
 * the local Node server. There is no admin surface and no storage here: it is a
 * stateless echo/canned-response endpoint, and requests only matter if a
 * channel is explicitly pointed at it.
 *
 * Deployed via scripts/fake-upstream.worker.jsonc.
 */
import { handle } from './lib/fake-protocol.mjs';

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({ ok: true, role: 'fake-upstream' });
    }

    let body = null;
    if (request.method === 'POST') {
      const raw = await request.text();
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        /* handlers cope with null */
      }
    }

    const headers = {};
    for (const [k, v] of request.headers) headers[k.toLowerCase()] = v;

    const res = handle({ path: url.pathname, headers, body });

    if (res.sse) {
      return new Response(res.sse, {
        status: res.status,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        },
      });
    }
    return Response.json(res.json, { status: res.status });
  },
};
