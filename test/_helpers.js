/**
 * Shared test utilities. Not a test file.
 */

export function makeScriptedFetch(script) {
  const queue = [...script];
  const calls = [];
  async function fetchImpl(url, options) {
    calls.push({ url, options });
    const next = queue.shift();
    if (!next) {
      throw new Error(`scripted fetch exhausted at call #${calls.length} (${url})`);
    }
    if (typeof next === 'function') {
      return next({ url, options });
    }
    if (next.throws) throw next.throws;
    const bodyText =
      typeof next.body === 'string' ? next.body : JSON.stringify(next.body ?? {});
    return makeResponse(next.status ?? 200, bodyText, next.headers);
  }
  return { fetch: fetchImpl, calls, queue };
}

function makeResponse(status, bodyText, extraHeaders) {
  const map = new Map(Object.entries(extraHeaders || {}).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return map.get(String(name).toLowerCase()) ?? null;
      },
    },
    async text() {
      return bodyText;
    },
  };
}

/** Build a usage_report payload from compact descriptions. */
export function makeUsagePayload(buckets, nextPage = null) {
  return {
    data: buckets.map((b) => ({
      starting_at: `${b.date}T00:00:00.000Z`,
      results: (b.results || []).map((r) => ({
        workspace_id: r.workspace ?? null,
        model: r.model,
        uncached_input_tokens: r.uncached ?? 0,
        cache_read_input_tokens: r.cacheRead ?? 0,
        cache_creation: r.cacheCreation ?? { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
        output_tokens: r.output ?? 0,
      })),
    })),
    next_page: nextPage,
  };
}

/** Build a cost_report payload from compact descriptions. */
export function makeCostPayload(buckets, nextPage = null) {
  return {
    data: buckets.map((b) => ({
      starting_at: `${b.date}T00:00:00.000Z`,
      results: (b.results || []).map((r) => ({
        workspace_id: r.workspace ?? null,
        amount: String(r.amount),
        currency: 'USD',
        cost_type: r.cost_type ?? 'tokens',
      })),
    })),
    next_page: nextPage,
  };
}
