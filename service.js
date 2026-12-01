import http from 'node:http';

// Use the local proxy configured for this OpenCode provider. Never follow
// redirects or accept a destination from a quota request.
const usageUrl = 'http://127.0.0.1:2455/v1/usage';
const providerId = 'ext-codex-lb-usage';
const secondsByWindow = { '5h': 18_000, daily: 86_400, '7d': 604_800, weekly: 604_800 };
const countFormat = new Intl.NumberFormat('en-US');
const costFormat = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 4,
});

const validNumber = (value) => Number.isFinite(value) && value >= 0;
const percent = (value) => Math.min(100, Math.max(0, value));
const failure = (error, configured = true) => ({ ok: false, configured, error, usage: null });

export function normalizeUsage(payload) {
  if (!validNumber(payload?.request_count) || !validNumber(payload.total_tokens)) return null;

  const windows = new Map();
  const models = new Map();
  const upstream = Array.isArray(payload.upstream_limits) ? payload.upstream_limits : [];
  const limits = Array.isArray(payload.limits) ? payload.limits : [];
  for (const [section, rows] of [['key', limits], ['upstream', upstream]]) {
    for (const row of rows) {
      if (!validNumber(row?.current_value) || !validNumber(row.max_value) || row.max_value === 0) continue;
      if (!/^[a-z0-9_]{1,32}$/.test(row.limit_type ?? '') || !/^[a-z0-9_]{1,16}$/.test(row.limit_window ?? '')) continue;
      const isUpstream = section === 'upstream' || row.source === 'upstream' || upstream.some((candidate) =>
        candidate?.limit_type === row.limit_type && candidate.limit_window === row.limit_window &&
        candidate.model_filter === row.model_filter && candidate.max_value === row.max_value &&
        candidate.current_value === row.current_value && candidate.reset_at === row.reset_at,
      );
      const period = row.limit_window === '7d' ? 'weekly' : row.limit_window;
      const name = isUpstream && row.limit_type === 'credits' ? period :
        `${isUpstream ? 'upstream' : 'key'}_${row.limit_type}_${period}`;
      const window = {
        usedPercent: percent(100 * (row.current_value / row.max_value)),
        valueLabel: `${countFormat.format(row.current_value)} / ${countFormat.format(row.max_value)}`,
      };
      if (Object.hasOwn(secondsByWindow, period)) window.windowSeconds = secondsByWindow[period];
      const resetAt = typeof row.reset_at === 'string' ? Date.parse(row.reset_at) : NaN;
      if (Number.isFinite(resetAt)) window.resetAt = resetAt;

      if (typeof row.model_filter === 'string' && row.model_filter) {
        if (!models.has(row.model_filter)) models.set(row.model_filter, new Map());
        models.get(row.model_filter).set(name, window);
      } else {
        windows.set(name, window);
      }
    }
  }

  for (const [field, period] of [['primary', '5h'], ['secondary', 'weekly']]) {
    const remaining = payload.account_pool_usage?.[field];
    if (validNumber(remaining) && remaining <= 100) {
      windows.set(`pool_${period}`, { usedPercent: 100 - remaining, windowSeconds: secondsByWindow[period] });
    }
  }
  windows.set('requests', { usedPercent: null, valueLabel: countFormat.format(payload.request_count) });
  windows.set('total_tokens', { usedPercent: null, valueLabel: countFormat.format(payload.total_tokens) });
  if (validNumber(payload.total_cost_usd)) {
    windows.set('total_cost', { usedPercent: null, valueLabel: costFormat.format(payload.total_cost_usd) });
  }

  return {
    windows: Object.fromEntries(windows),
    ...(models.size ? { models: Object.fromEntries(Array.from(models, ([model, rows]) =>
      [model, { windows: Object.fromEntries(rows) }],
    )) } : {}),
  };
}

async function readUsage(credential) {
  if (credential?.type !== 'api' || !credential.key) {
    return failure('Store the Codex LB API key under Settings → Providers.', false);
  }
  let response;
  try {
    response = await fetch(usageUrl, {
      headers: { authorization: `Bearer ${credential.key}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return failure('Could not reach Codex LB at 127.0.0.1:2455. Check that it is running.');
  }
  if (response.status === 401 || response.status === 403) {
    return failure('Codex LB refused the stored API key. Check it under Settings → Providers.');
  }
  if (!response.ok) return failure(`Codex LB returned HTTP ${response.status} from /v1/usage.`);

  const usage = normalizeUsage(await response.json().catch(() => null));
  if (!usage) return failure('Codex LB returned an unrecognized usage response.');
  return { ok: true, configured: true, usage };
}

function send(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function handleRequest(request, response, token) {
  if (request.headers.authorization !== `Bearer ${token}`) {
    return send(response, 401, { error: 'Unauthorized' });
  }
  if (request.method === 'GET' && request.url === '/health') return send(response, 200, { ok: true });
  if (request.method !== 'POST' || request.url !== '/quota') return send(response, 404, { error: 'Not found' });

  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 65_536) return send(response, 413, { error: 'Request too large' });
    chunks.push(chunk);
  }
  let call;
  try {
    call = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return send(response, 400, { error: 'Invalid JSON' });
  }
  if (call?.v !== 1 || typeof call.requestId !== 'string' || call.method !== 'usage.read' ||
      call.provider !== providerId || !call.input?.credentials || typeof call.input.credentials !== 'object') {
    return send(response, 400, { error: 'Invalid usage request' });
  }
  const data = await readUsage(call.input.credentials['codex-lb']);
  send(response, 200, { ok: true, data });
}

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN;
if (port && token) {
  http.createServer((request, response) => {
    handleRequest(request, response, token).catch(() => {
      if (!response.headersSent) send(response, 500, { error: 'Could not read Codex LB usage' });
    });
  }).listen(port, '127.0.0.1');
}
