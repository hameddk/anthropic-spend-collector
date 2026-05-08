import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  runCollector,
  flattenUsageReport,
  flattenCostReport,
  mergeUsageAndCost,
  sumUsageInputTokens,
} from '../src/index.js';
import { makeScriptedFetch, makeUsagePayload, makeCostPayload } from './_helpers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf8'));

describe('sumUsageInputTokens', () => {
  it('sums uncached + cache-read + ephemeral 5m + ephemeral 1h', () => {
    const total = sumUsageInputTokens({
      uncached_input_tokens: 100,
      cache_read_input_tokens: 25,
      cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 10 },
    });
    assert.equal(total, 140);
  });

  it('handles missing fields as zero', () => {
    assert.equal(sumUsageInputTokens({}), 0);
    assert.equal(sumUsageInputTokens({ uncached_input_tokens: 100 }), 100);
  });
});

describe('flattenUsageReport', () => {
  it('flattens captured fixture into per-(date,workspace,model) rows', () => {
    const rows = flattenUsageReport(fixture('usage-report-3day.json'));
    assert.equal(rows.length, 3);
    const apr1Sonnet = rows.find((r) => r.date === '2026-04-01' && r.model === 'claude-sonnet-4.5');
    assert.equal(apr1Sonnet.tokens_input, 100000 + 25000 + 5000);
    assert.equal(apr1Sonnet.tokens_output, 40000);
    assert.equal(apr1Sonnet.workspace, 'wrkspc_alpha');
  });

  it('returns empty array for empty payload', () => {
    assert.deepEqual(flattenUsageReport({ data: [] }), []);
    assert.deepEqual(flattenUsageReport(null), []);
  });
});

describe('flattenCostReport', () => {
  it('parses string amounts into numbers', () => {
    const rows = flattenCostReport(fixture('cost-report-3day.json'));
    assert.equal(rows.length, 3);
    assert.equal(rows[0].costUsd, 12.5);
    assert.equal(rows[1].costUsd, 25);
    assert.equal(rows[2].costUsd, 0.75);
  });

  it('skips rows with non-finite amounts', () => {
    const rows = flattenCostReport({
      data: [
        {
          starting_at: '2026-04-01T00:00:00.000Z',
          results: [
            { workspace_id: 'w', amount: 'not-a-number' },
            { workspace_id: 'w', amount: '5.0' },
          ],
        },
      ],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].costUsd, 5);
  });
});

describe('mergeUsageAndCost', () => {
  it('distributes cost across models proportional to total tokens', () => {
    const usage = flattenUsageReport(fixture('usage-report-3day.json'));
    const cost = flattenCostReport(fixture('cost-report-3day.json'));
    const merged = mergeUsageAndCost(usage, cost);

    // Day 1: sonnet has 170k tokens, haiku has 60k. Total 230k.
    // Cost $12.50 distributed: sonnet ~$9.24, haiku ~$3.26.
    const day1Sonnet = merged.find(
      (m) => m.date === '2026-04-01' && m.model === 'claude-sonnet-4.5'
    );
    const day1Haiku = merged.find(
      (m) => m.date === '2026-04-01' && m.model === 'claude-haiku-4.5'
    );
    assert.ok(Math.abs(day1Sonnet.cost_usd - 12.5 * (170000 / 230000)) < 1e-9);
    assert.ok(Math.abs(day1Haiku.cost_usd - 12.5 * (60000 / 230000)) < 1e-9);
    // Sum equals input cost exactly.
    assert.ok(Math.abs(day1Sonnet.cost_usd + day1Haiku.cost_usd - 12.5) < 1e-9);
  });

  it('emits aggregate row when cost has no matching usage row (e.g. web_search day)', () => {
    const usage = flattenUsageReport(fixture('usage-report-3day.json'));
    const cost = flattenCostReport(fixture('cost-report-3day.json'));
    const merged = mergeUsageAndCost(usage, cost);

    // Day 3 has cost ($0.75 web_search) but no token usage → expect aggregate row.
    const day3 = merged.filter((m) => m.date === '2026-04-03');
    assert.equal(day3.length, 1);
    assert.equal(day3[0].model, 'aggregate');
    assert.equal(day3[0].tokens_input, 0);
    assert.equal(day3[0].tokens_output, 0);
    assert.equal(day3[0].cost_usd, 0.75);
  });

  it('keeps usage rows with cost_usd null when no cost data exists for that bucket', () => {
    const usage = [
      { date: '2026-04-01', workspace: 'w1', model: 'm1', tokens_input: 100, tokens_output: 50, raw: {} },
    ];
    const merged = mergeUsageAndCost(usage, []);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].cost_usd, null);
  });
});

describe('runCollector — happy path', () => {
  it('fetches both endpoints and emits merged rows', async () => {
    const usagePayload = fixture('usage-report-3day.json');
    const costPayload = fixture('cost-report-3day.json');
    const { fetch, calls } = makeScriptedFetch([
      { status: 200, body: usagePayload },
      { status: 200, body: costPayload },
    ]);
    const r = await runCollector({
      apiKey: 'sk-ant-admin-test',
      from: '2026-04-01',
      to: '2026-04-03',
      fetch,
    });
    assert.equal(r.ok, true);
    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /usage_report\/messages/);
    assert.match(calls[1].url, /cost_report/);
    assert.equal(r.meta.via, 'cost_report+usage_report');
    assert.equal(r.meta.pages_fetched, 2);

    // Verify identity shape
    const sonnet = r.rows.find((row) => row.tool === 'claude-sonnet-4.5' && row.date === '2026-04-01');
    assert.equal(sonnet.identity, 'wrkspc_alpha');
    assert.equal(sonnet.identityType, 'workspace_id');
    assert.equal(sonnet.session_minutes, 0);
    assert.ok(sonnet.cost_usd > 0);
  });

  it('emits warning when cost_report fails but usage succeeds', async () => {
    const { fetch } = makeScriptedFetch([
      { status: 200, body: fixture('usage-report-3day.json') },
      { status: 500, body: 'internal' },
    ]);
    const r = await runCollector({
      apiKey: 'sk-ant-admin-test',
      from: '2026-04-01',
      to: '2026-04-03',
      fetch,
    });
    assert.equal(r.ok, true);
    assert.equal(r.meta.warnings.length, 1);
    assert.match(r.meta.warnings[0], /cost_report failed/);
    // All rows have null cost when cost_report failed.
    for (const row of r.rows) {
      assert.equal(row.cost_usd, null);
    }
  });

  it('passes workspaceId filter to both endpoints', async () => {
    const { fetch, calls } = makeScriptedFetch([
      { status: 200, body: makeUsagePayload([]) },
      { status: 200, body: makeCostPayload([]) },
    ]);
    await runCollector({
      apiKey: 'sk-ant-admin-test',
      workspaceId: 'wrkspc_alpha',
      from: '2026-04-01',
      to: '2026-04-03',
      fetch,
    });
    for (const c of calls) {
      assert.match(c.url, /workspace_ids%5B%5D=wrkspc_alpha/);
    }
  });
});

describe('runCollector — error mapping', () => {
  it('401 from usage report → errorType=auth with admin key hint', async () => {
    const { fetch } = makeScriptedFetch([
      { status: 401, body: { error: 'invalid_api_key' } },
    ]);
    const r = await runCollector({
      apiKey: 'sk-ant-admin-x',
      from: '2026-04-01',
      to: '2026-04-02',
      fetch,
    });
    assert.equal(r.errorType, 'auth');
    assert.match(r.error, /sk-ant-admin/);
  });

  it('429 from usage report → errorType=rate_limit', async () => {
    const { fetch } = makeScriptedFetch([
      { status: 429, body: 'rate', headers: { 'Retry-After': '5' } },
    ]);
    const r = await runCollector({
      apiKey: 'sk-ant-admin-x',
      from: '2026-04-01',
      to: '2026-04-02',
      fetch,
    });
    assert.equal(r.errorType, 'rate_limit');
  });

  it('500 from usage report → errorType=parse (fallback when no cause)', async () => {
    const { fetch } = makeScriptedFetch([{ status: 500, body: 'internal' }]);
    const r = await runCollector({
      apiKey: 'sk-ant-admin-x',
      from: '2026-04-01',
      to: '2026-04-02',
      fetch,
    });
    assert.equal(r.errorType, 'parse');
    assert.equal(r.error.includes('500'), true);
  });

  it('network error → errorType=network', async () => {
    const { fetch } = makeScriptedFetch([{ throws: new Error('ECONNREFUSED') }]);
    const r = await runCollector({
      apiKey: 'sk-ant-admin-x',
      from: '2026-04-01',
      to: '2026-04-02',
      fetch,
    });
    assert.equal(r.errorType, 'network');
  });

  it('non-JSON body → errorType=parse', async () => {
    const { fetch } = makeScriptedFetch([{ status: 200, body: '<html>error</html>' }]);
    const r = await runCollector({
      apiKey: 'sk-ant-admin-x',
      from: '2026-04-01',
      to: '2026-04-02',
      fetch,
    });
    assert.equal(r.errorType, 'parse');
  });

  it('cost_report 401 → errorType=auth (auth is fatal even when usage succeeded)', async () => {
    const { fetch } = makeScriptedFetch([
      { status: 200, body: fixture('usage-report-3day.json') },
      { status: 401, body: { error: 'invalid_api_key' } },
    ]);
    const r = await runCollector({
      apiKey: 'sk-ant-admin-x',
      from: '2026-04-01',
      to: '2026-04-03',
      fetch,
    });
    assert.equal(r.errorType, 'auth');
  });
});
