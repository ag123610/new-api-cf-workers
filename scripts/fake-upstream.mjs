/**
 * Fake upstream for scripts/test-e2e.mjs. Speaks OpenAI on /openai/* and
 * Anthropic on /anthropic/*. Protocol behaviour is shared with the Worker build
 * (scripts/fake-upstream.worker.mjs) via scripts/lib/fake-protocol.mjs.
 *
 * Usage: node scripts/fake-upstream.mjs [port]
 */
import { createServer } from 'node:http';
import { handle } from './lib/fake-protocol.mjs';

const PORT = Number(process.argv[2] || process.env.PORT || 8899);

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/health') {
    const s = JSON.stringify({ ok: true, role: 'fake-upstream' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(s);
  }

  const bufs = [];
  req.on('data', (d) => bufs.push(d));
  req.on('end', () => {
    const raw = Buffer.concat(bufs).toString('utf8');
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      /* handlers cope with null */
    }

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = String(v);

    console.log(`  <- ${req.method} ${url.pathname}${body?.stream ? ' (stream)' : ''}`);
    const out = handle({ path: url.pathname, headers, body });

    if (out.sseFrames) {
      // Paced stream: one frame per tick, so a client can disconnect part way
      // through and the relay's handling of that can be observed.
      res.writeHead(out.status, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      let i = 0;
      const tick = () => {
        if (res.writableEnded || i >= out.sseFrames.length) return res.end();
        res.write(out.sseFrames[i++]);
        setTimeout(tick, out.frameDelayMs ?? 100);
      };
      return tick();
    }
    if (out.sse) {
      res.writeHead(out.status, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      return res.end(out.sse);
    }
    const s = JSON.stringify(out.json);
    res.writeHead(out.status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(s),
    });
    res.end(s);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`fake upstream listening on http://127.0.0.1:${PORT}`);
  console.log(`  openai:    http://127.0.0.1:${PORT}/openai`);
  console.log(`  anthropic: http://127.0.0.1:${PORT}/anthropic`);
});
