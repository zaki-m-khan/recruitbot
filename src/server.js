/**
 * Dashboard HTTP server. Built on node:http so the project keeps its single
 * dependency and there is no framework to keep patched on a box that will sit
 * unattended for six months.
 *
 * SECURITY: binds to 127.0.0.1 by default, so the dashboard is only reachable
 * through an SSH tunnel:
 *
 *     ssh -N -L 8787:localhost:8787 ubuntu@YOUR_SERVER
 *
 * Binding to anything else puts your job search on the public internet, so a
 * token is mandatory in that case and the server refuses to start without one.
 */

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { STATUSES } from './store.js';
import { systemStatus } from './system.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const json = (res, code, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
};

/** Constant-time compare that tolerates differing lengths. */
function tokenMatches(given, expected) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createDashboardServer({ store, settings, scheduler = null, logger = console }) {
  const bind = settings.dashboardBind ?? '127.0.0.1';
  const token = settings.dashboardToken ?? '';
  const isLocal = bind === '127.0.0.1' || bind === 'localhost' || bind === '::1';

  if (!isLocal && !token) {
    throw new Error(
      `Refusing to bind the dashboard to ${bind} without DASHBOARD_TOKEN set. ` +
        'Either keep DASHBOARD_BIND=127.0.0.1 and use an SSH tunnel, or set a token.',
    );
  }

  // Read once at startup; the dashboard is a single static file.
  let html;
  try {
    html = readFileSync(join(HERE, 'dashboard.html'), 'utf8');
  } catch {
    html = '<h1>dashboard.html missing</h1>';
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;

    try {
      // --- Auth ---------------------------------------------------------------
      if (token) {
        const given = req.headers['x-auth-token'] ?? url.searchParams.get('token');
        if (!tokenMatches(given, token)) {
          return json(res, 401, { error: 'unauthorized' });
        }
      }

      // --- Static -------------------------------------------------------------
      if (path === '/' || path === '/index.html') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          // No external resources are referenced; lock that in.
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(html);
      }

      // --- API ----------------------------------------------------------------
      if (path === '/api/stats' && req.method === 'GET') {
        const day = Date.now() - 86_400_000;
        const week = Date.now() - 7 * 86_400_000;
        const { samples: lat, backfilled } = store.latencyProfile(week);
        const pct = (p) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * p))] : null);
        const counts = store.counts();

        return json(res, 200, {
          postingsTracked: counts.seen,
          sourcesActive: counts.sources,
          sourcesDisabled: counts.disabled,
          matched: store.trackedCount(),
          open: store.trackedCount('open'),
          alerts24h: store.alertsSince(day).filter((a) => a.kind !== 'health').length,
          alerts7d: store.alertsSince(week).filter((a) => a.kind !== 'health').length,
          latency: { p50: pct(0.5), p90: pct(0.9), samples: lat.length, backfilled },
          statuses: store.statusBreakdown(),
          levels: store.levelBreakdown(),
          families: store.familyBreakdown(),
          scheduler: scheduler?.stats() ?? null,
          serverTime: Date.now(),
        });
      }

      if (path === '/api/activity' && req.method === 'GET') {
        return json(res, 200, { byDay: store.alertsByDay(14) });
      }

      if (path === '/api/sources' && req.method === 'GET') {
        return json(res, 200, { sources: store.sourceHealth() });
      }

      // Host and process vitals. Deliberately behind the same auth as
      // everything else — it discloses hostname, uptime and disk usage.
      if (path === '/api/status' && req.method === 'GET') {
        return json(res, 200, await systemStatus({ store, settings, scheduler }));
      }

      if (path === '/api/postings' && req.method === 'GET') {
        const status = url.searchParams.get('status') || null;
        const query = url.searchParams.get('q') || null;
        const level = url.searchParams.get('level') || null;
        const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 500);
        const offset = Number(url.searchParams.get('offset')) || 0;
        return json(res, 200, {
          postings: store.trackedPostings({ status, query, level, limit, offset }),
          total: store.trackedCount(status),
          statuses: STATUSES,
        });
      }

      const patch = path.match(/^\/api\/postings\/([a-f0-9]{6,64})$/);
      if (patch && (req.method === 'PATCH' || req.method === 'POST')) {
        const body = await readBody(req);
        if (body.status !== undefined && !STATUSES.includes(body.status)) {
          return json(res, 400, { error: `status must be one of ${STATUSES.join(', ')}` });
        }
        const saved = store.setApplication(patch[1], {
          status: body.status,
          notes: body.notes,
          recruiter: body.recruiter,
        });
        return json(res, 200, { application: saved });
      }

      return json(res, 404, { error: 'not found' });
    } catch (err) {
      logger.error(`dashboard ${path}: ${err.message}`);
      return json(res, 500, { error: err.message });
    }
  });

  return {
    server,
    listen() {
      return new Promise((resolve) => {
        server.listen(settings.dashboardPort, bind, () => {
          logger.info(
            `dashboard on http://${bind}:${settings.dashboardPort}` +
              (isLocal ? '  (tunnel: ssh -N -L 8787:localhost:8787 <user>@<server>)' : '  [token required]'),
          );
          resolve(server);
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
