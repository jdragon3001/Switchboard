// Builds the Hono app. Both runtimes (Workers and Node.js) serve this same app.
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { adminRoutes } from './admin.ts';
import { agentRoutes } from './agent.ts';
import type { Env } from './config.ts';
import { fileRoutes } from './files.ts';
import { handleRpc } from './mcp.ts';
import { bearerValid, oauthRoutes, unauthorized } from './oauth.ts';

export type AppEnv = { Variables: { env: Env } };

export function createApp(getEnv: (c: unknown) => Promise<Env>): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('env', await getEnv(c));
    await next();
    const h = c.res.headers;
    h.set('X-Content-Type-Options', 'nosniff');
    h.set('Referrer-Policy', 'no-referrer');
    h.set('X-Frame-Options', 'DENY');
    h.set(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    if (c.req.url.startsWith('https://')) h.set('Strict-Transport-Security', 'max-age=31536000');
  });

  // The endpoints Claude and the MCP Inspector call use bearer tokens, never cookies, so any origin may call them.
  const api = cors({
    origin: '*',
    allowHeaders: [
      'Authorization',
      'Content-Type',
      'Mcp-Protocol-Version',
      'Mcp-Session-Id',
      'Last-Event-ID',
    ],
    exposeHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'],
    allowMethods: ['GET', 'POST', 'OPTIONS'],
  });
  for (const path of ['/mcp', '/token', '/register', '/.well-known/*']) app.use(path, api);

  app.get('/healthz', (c) => c.json({ ok: true }));

  oauthRoutes(app);
  adminRoutes(app);
  agentRoutes(app);
  fileRoutes(app);

  app.post('/mcp', async (c) => {
    if (!(await bearerValid(c))) return unauthorized(c);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
    }
    const env = c.var.env;
    if (Array.isArray(body)) {
      const replies = (await Promise.all(body.map((m) => handleRpc(env, m)))).filter(Boolean);
      return replies.length ? c.json(replies) : c.body(null, 202);
    }
    const reply = await handleRpc(env, body);
    return reply ? c.json(reply) : c.body(null, 202);
  });

  // Stateless server: no event stream to open and no session to end.
  app.on(['GET', 'DELETE'], '/mcp', (c) => c.body(null, 405, { Allow: 'POST' }));

  app.notFound((c) => c.text('Not found', 404));
  app.onError((err, c) => {
    console.error('request failed:', err.name, err.message.slice(0, 200));
    return c.text('Internal error', 500);
  });

  return app;
}
