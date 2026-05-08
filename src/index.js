/**
 * @hameddk/anthropic-spend-collector — pull real spend + token usage from Anthropic's
 * Admin Usage and Cost Report APIs.
 *
 * Pure data-fetcher. Caller supplies the Admin API key.
 * No DB, no filesystem, no business logic.
 */

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_BASE = 'https://api.anthropic.com';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class AnthropicSpendError extends Error {
  constructor(message, { cause } = {}) {
    super(message);
    this.name = 'AnthropicSpendError';
    if (cause) this.cause = cause;
  }
}

export class AnthropicSpendConfigError extends AnthropicSpendError {
  constructor(message, opts) {
    super(message, opts);
    this.name = 'AnthropicSpendConfigError';
  }
}

export class AnthropicSpendAuthError extends AnthropicSpendError {
  constructor(message, { status, body, cause } = {}) {
    super(message, { cause });
    this.name = 'AnthropicSpendAuthError';
    this.status = status;
    this.body = body;
  }
}

export class AnthropicSpendRateLimitError extends AnthropicSpendError {
  constructor(message, { retryAfter, body, cause } = {}) {
    super(message, { cause });
    this.name = 'AnthropicSpendRateLimitError';
    this.retryAfter = retryAfter;
    this.body = body;
  }
}

export class AnthropicSpendApiError extends AnthropicSpendError {
  constructor(message, { status, body, cause } = {}) {
    super(message, { cause });
    this.name = 'AnthropicSpendApiError';
    this.status = status;
    this.body = body;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ADMIN_KEY_HINT =
  'Admin API key required (sk-ant-admin-…). Standard inference keys (sk-ant-api-…) cannot read organization usage.';

function isAdminKey(key) {
  return /^sk-ant-admin-/.test(String(key || '').trim());
}

function isStandardInferenceKey(key) {
  return /^sk-ant-api-/.test(String(key || '').trim());
}

function isoDateOnly(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s));
}

function inclusiveDaySpan(fromStr, toStr) {
  const a = Date.parse(`${fromStr}T00:00:00.000Z`);
  const b = Date.parse(`${toStr}T00:00:00.000Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 1;
  return Math.max(1, Math.floor((b - a) / 86400000) + 1);
}

async function safeReadText(res) {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

function classifyHttpError(status, body, endpoint) {
  if (status === 401 || status === 403) {
    return new AnthropicSpendAuthError(
      `Anthropic auth failed (${status}) calling ${endpoint}. ${ADMIN_KEY_HINT}`,
      { status, body }
    );
  }
  if (status === 429) {
    return new AnthropicSpendRateLimitError(`Anthropic rate limited (${status}) calling ${endpoint}`, {
      retryAfter: null,
      body,
    });
  }
  return new AnthropicSpendApiError(`Anthropic API error ${status} calling ${endpoint}`, {
    status,
    body,
  });
}

// ---------------------------------------------------------------------------
// Core fetchers (paginated)
// ---------------------------------------------------------------------------

async function fetchAllPages(url, headers, fetchImpl, endpointLabel) {
  const merged = { data: [] };
  const base = new URL(url.toString());
  let cursor = null;
  let pages = 0;

  for (;;) {
    const u = new URL(base.toString());
    if (cursor) u.searchParams.set('page', cursor);

    let res;
    try {
      res = await fetchImpl(u.toString(), { method: 'GET', headers });
    } catch (cause) {
      throw new AnthropicSpendApiError(`Network error calling ${endpointLabel}: ${cause.message}`, {
        cause,
      });
    }

    pages++;
    const text = await safeReadText(res);

    if (!res.ok) {
      throw classifyHttpError(res.status, text, endpointLabel);
    }

    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch (cause) {
      throw new AnthropicSpendApiError(`${endpointLabel} returned non-JSON (${res.status})`, {
        status: res.status,
        body: text,
        cause,
      });
    }

    if (Array.isArray(payload.data)) merged.data.push(...payload.data);
    cursor = payload.next_page || null;
    if (!cursor) break;
  }

  return { payload: merged, pages };
}

function buildUsageReportUrl(baseUrl, from, to, workspaceId) {
  const spanDays = inclusiveDaySpan(from, to);
  const startingAt = `${from}T00:00:00.000Z`;
  const endExclusive = new Date(`${to}T00:00:00.000Z`);
  endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
  const endingAt = endExclusive.toISOString();

  const url = new URL(`${baseUrl}/v1/organizations/usage_report/messages`);
  url.searchParams.set('starting_at', startingAt);
  url.searchParams.set('ending_at', endingAt);
  url.searchParams.set('bucket_width', '1d');
  // limit: 31 max per docs; works for any range because we paginate.
  url.searchParams.set('limit', String(Math.min(31, Math.max(1, spanDays))));
  url.searchParams.append('group_by[]', 'workspace_id');
  url.searchParams.append('group_by[]', 'model');
  if (workspaceId) url.searchParams.append('workspace_ids[]', workspaceId);
  return url;
}

function buildCostReportUrl(baseUrl, from, to, workspaceId) {
  const spanDays = inclusiveDaySpan(from, to);
  const startingAt = `${from}T00:00:00.000Z`;
  const endExclusive = new Date(`${to}T00:00:00.000Z`);
  endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
  const endingAt = endExclusive.toISOString();

  const url = new URL(`${baseUrl}/v1/organizations/cost_report`);
  url.searchParams.set('starting_at', startingAt);
  url.searchParams.set('ending_at', endingAt);
  url.searchParams.set('bucket_width', '1d');
  url.searchParams.set('limit', String(Math.min(31, Math.max(1, spanDays))));
  url.searchParams.append('group_by[]', 'workspace_id');
  if (workspaceId) url.searchParams.append('workspace_ids[]', workspaceId);
  return url;
}

// ---------------------------------------------------------------------------
// Row extraction
// ---------------------------------------------------------------------------

/**
 * Sum input-side tokens from a single Messages usage report row.
 * Includes uncached input + cache reads + cache creation (1h + 5m).
 */
export function sumUsageInputTokens(item) {
  const uncached = Number(item?.uncached_input_tokens ?? 0) || 0;
  const cacheRead = Number(item?.cache_read_input_tokens ?? 0) || 0;
  const cc = item?.cache_creation || {};
  const e1h = Number(cc.ephemeral_1h_input_tokens ?? 0) || 0;
  const e5m = Number(cc.ephemeral_5m_input_tokens ?? 0) || 0;
  return uncached + cacheRead + e1h + e5m;
}

/**
 * Convert usage_report buckets to a flat array of { date, workspace, model, in, out, raw }.
 * @param {object} payload  Merged response from usage_report/messages.
 */
export function flattenUsageReport(payload) {
  const out = [];
  const buckets = Array.isArray(payload?.data) ? payload.data : [];
  for (const bucket of buckets) {
    const date = bucket?.starting_at ? String(bucket.starting_at).slice(0, 10) : null;
    if (!date) continue;
    const inner = Array.isArray(bucket?.results) ? bucket.results : [];
    for (const r of inner) {
      out.push({
        date,
        workspace: r?.workspace_id || null,
        model: r?.model || null,
        tokens_input: sumUsageInputTokens(r),
        tokens_output: Number(r?.output_tokens ?? 0) || 0,
        raw: r,
      });
    }
  }
  return out;
}

/**
 * Convert cost_report buckets to a flat array of { date, workspace, costUsd, raw }.
 * Cost amounts in cost_report are decimal strings in USD.
 */
export function flattenCostReport(payload) {
  const out = [];
  const buckets = Array.isArray(payload?.data) ? payload.data : [];
  for (const bucket of buckets) {
    const date = bucket?.starting_at ? String(bucket.starting_at).slice(0, 10) : null;
    if (!date) continue;
    const inner = Array.isArray(bucket?.results) ? bucket.results : [];
    for (const r of inner) {
      const amountRaw = r?.amount ?? r?.cost ?? r?.total_cost;
      const amount = Number(amountRaw);
      if (!Number.isFinite(amount)) continue;
      out.push({
        date,
        workspace: r?.workspace_id || null,
        costUsd: amount,
        raw: r,
      });
    }
  }
  return out;
}

/**
 * Merge usage rows (per workspace+model) with cost rows (per workspace).
 *
 * For each (date, workspace) pair, the cost from cost_report is distributed
 * across that workspace's models in usage_report proportional to total tokens
 * (input + output). When a cost row has no matching usage row, an aggregate
 * row with zero tokens is emitted so the cost is not silently dropped.
 *
 * Documented heuristic: per-model cost attribution is proportional to tokens.
 * Anthropic's cost_report does not currently expose per-model spend.
 */
export function mergeUsageAndCost(usageRows, costRows) {
  // Index usage rows by `${date}|${workspace}` for proportional distribution.
  const byBucket = new Map();
  for (const u of usageRows) {
    const key = `${u.date}|${u.workspace ?? ''}`;
    const arr = byBucket.get(key) ?? [];
    arr.push(u);
    byBucket.set(key, arr);
  }

  // Initialize merged rows from usage; cost defaults to null until distributed.
  const merged = usageRows.map((u) => ({
    date: u.date,
    workspace: u.workspace,
    model: u.model,
    tokens_input: u.tokens_input,
    tokens_output: u.tokens_output,
    cost_usd: null,
    raw: { usage: u.raw },
  }));

  // Distribute each cost row.
  for (const c of costRows) {
    const key = `${c.date}|${c.workspace ?? ''}`;
    const wsRows = byBucket.get(key) ?? [];
    const totalTokens = wsRows.reduce((s, r) => s + r.tokens_input + r.tokens_output, 0);

    if (totalTokens === 0 || wsRows.length === 0) {
      // Cost without matching token data — emit aggregate row.
      merged.push({
        date: c.date,
        workspace: c.workspace,
        model: 'aggregate',
        tokens_input: 0,
        tokens_output: 0,
        cost_usd: c.costUsd,
        raw: { cost: c.raw },
      });
      continue;
    }

    // Distribute cost proportional to (tokens_input + tokens_output).
    for (const r of wsRows) {
      const idx = merged.findIndex(
        (m) => m.date === r.date && m.workspace === r.workspace && m.model === r.model
      );
      if (idx < 0) continue;
      const share = (r.tokens_input + r.tokens_output) / totalTokens;
      const portion = c.costUsd * share;
      merged[idx].cost_usd = (merged[idx].cost_usd ?? 0) + portion;
      merged[idx].raw.cost = c.raw;
    }
  }

  return merged;
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} CollectorRow
 * @property {string} date           ISO YYYY-MM-DD (UTC).
 * @property {string|null} identity  Vendor identity — workspace_id or null.
 * @property {'workspace_id'|'aggregate'} identityType
 * @property {string|null} tool      Model name, or 'aggregate' for cost-only rows.
 * @property {number} tokens_input
 * @property {number} tokens_output
 * @property {number|null} cost_usd  Real USD from cost_report, distributed by token share.
 * @property {number} session_minutes  Always 0 for this collector.
 * @property {object} raw            Original API payload fragments.
 */

/**
 * @typedef {Object} RunArgs
 * @property {string} apiKey                 Required. Admin API key (`sk-ant-admin-…`).
 * @property {string} from                   Required. ISO YYYY-MM-DD (UTC, inclusive).
 * @property {string} to                     Required. ISO YYYY-MM-DD (UTC, inclusive).
 * @property {string} [workspaceId]          Optional. Filter to a single workspace.
 * @property {string} [baseUrl]              Override Anthropic API host (testing only).
 * @property {typeof fetch} [fetch]          Override fetch (testing only).
 */

/**
 * Run the collector for a date range.
 *
 * @param {RunArgs} args
 * @returns {Promise<{ ok: true, rows: CollectorRow[], meta: { via: string, pages_fetched: number, warnings: string[] } } | { ok: false, error: string, errorType: 'auth'|'rate_limit'|'not_found'|'network'|'parse'|'config' }>}
 */
export async function runCollector(args) {
  // --- Validation ---
  try {
    if (!args || typeof args !== 'object') {
      throw new AnthropicSpendConfigError('runCollector: args object is required');
    }
    if (!args.apiKey || typeof args.apiKey !== 'string') {
      throw new AnthropicSpendConfigError('apiKey is required');
    }
    if (isStandardInferenceKey(args.apiKey)) {
      throw new AnthropicSpendConfigError(ADMIN_KEY_HINT);
    }
    if (!isAdminKey(args.apiKey)) {
      // Don't hard-fail unknown formats — just warn via API response if it fails.
    }
    if (!isoDateOnly(args.from)) {
      throw new AnthropicSpendConfigError('from must be ISO YYYY-MM-DD');
    }
    if (!isoDateOnly(args.to)) {
      throw new AnthropicSpendConfigError('to must be ISO YYYY-MM-DD');
    }
    if (args.from > args.to) {
      throw new AnthropicSpendConfigError(`from (${args.from}) must be <= to (${args.to})`);
    }
  } catch (err) {
    if (err instanceof AnthropicSpendConfigError) {
      return { ok: false, error: err.message, errorType: 'config' };
    }
    throw err;
  }

  const fetchImpl = args.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      error: 'fetch is not a function (and globalThis.fetch is unavailable)',
      errorType: 'config',
    };
  }

  const baseUrl = (args.baseUrl || DEFAULT_BASE).replace(/\/$/, '');
  const headers = {
    'x-api-key': args.apiKey.trim(),
    'anthropic-version': ANTHROPIC_VERSION,
    Accept: 'application/json',
  };

  const warnings = [];
  let totalPages = 0;

  // --- Usage report ---
  let usagePayload;
  try {
    const url = buildUsageReportUrl(baseUrl, args.from, args.to, args.workspaceId);
    const r = await fetchAllPages(url, headers, fetchImpl, 'usage_report/messages');
    usagePayload = r.payload;
    totalPages += r.pages;
  } catch (err) {
    return mapErrorToResult(err);
  }

  // --- Cost report ---
  let costPayload;
  try {
    const url = buildCostReportUrl(baseUrl, args.from, args.to, args.workspaceId);
    const r = await fetchAllPages(url, headers, fetchImpl, 'cost_report');
    costPayload = r.payload;
    totalPages += r.pages;
  } catch (err) {
    // If usage succeeded but cost failed, surface a warning and continue with no costs.
    if (err instanceof AnthropicSpendAuthError) {
      return mapErrorToResult(err);
    }
    warnings.push(`cost_report failed: ${err.message}; rows will have cost_usd: null`);
    costPayload = { data: [] };
  }

  // --- Flatten + merge ---
  const usageRows = flattenUsageReport(usagePayload);
  const costRows = flattenCostReport(costPayload);
  const merged = mergeUsageAndCost(usageRows, costRows);

  // Convert to public CollectorRow shape.
  const rows = merged.map((m) => ({
    date: m.date,
    identity: m.workspace,
    identityType: m.workspace ? 'workspace_id' : 'aggregate',
    tool: m.model,
    tokens_input: m.tokens_input,
    tokens_output: m.tokens_output,
    cost_usd: m.cost_usd,
    session_minutes: 0,
    raw: m.raw,
  }));

  return {
    ok: true,
    rows,
    meta: {
      via: 'cost_report+usage_report',
      pages_fetched: totalPages,
      warnings,
    },
  };
}

function mapErrorToResult(err) {
  if (err instanceof AnthropicSpendAuthError) {
    return { ok: false, error: err.message, errorType: 'auth' };
  }
  if (err instanceof AnthropicSpendRateLimitError) {
    return { ok: false, error: err.message, errorType: 'rate_limit' };
  }
  if (err instanceof AnthropicSpendApiError) {
    if (err.status === 404) return { ok: false, error: err.message, errorType: 'not_found' };
    // Distinguish network errors (fetch threw) from parse errors (response body unparsable
    // or HTTP error with status code) using the message prefix we set internally.
    if (/^Network error/.test(err.message)) {
      return { ok: false, error: err.message, errorType: 'network' };
    }
    return { ok: false, error: err.message, errorType: 'parse' };
  }
  return { ok: false, error: err.message || String(err), errorType: 'network' };
}
