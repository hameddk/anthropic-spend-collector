import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runCollector } from '../src/index.js';
import { makeScriptedFetch, makeUsagePayload, makeCostPayload } from './_helpers.js';

describe('pagination — multi-page cursor handling', () => {
  it('follows next_page cursor on usage_report and concatenates data', async () => {
    const page1 = makeUsagePayload(
      [
        { date: '2026-04-01', results: [{ workspace: 'w1', model: 'm1', uncached: 100, output: 50 }] },
      ],
      'cursor-2'
    );
    const page2 = makeUsagePayload(
      [
        { date: '2026-04-02', results: [{ workspace: 'w1', model: 'm1', uncached: 200, output: 100 }] },
      ],
      'cursor-3'
    );
    const page3 = makeUsagePayload(
      [
        { date: '2026-04-03', results: [{ workspace: 'w1', model: 'm1', uncached: 300, output: 150 }] },
      ],
      null
    );
    const { fetch, calls } = makeScriptedFetch([
      { status: 200, body: page1 },
      { status: 200, body: page2 },
      { status: 200, body: page3 },
      { status: 200, body: makeCostPayload([]) }, // cost_report — single empty page
    ]);
    const r = await runCollector({
      apiKey: 'sk-ant-admin-test',
      from: '2026-04-01',
      to: '2026-04-03',
      fetch,
    });
    assert.equal(r.ok, true);
    assert.equal(r.rows.length, 3);
    assert.equal(r.meta.pages_fetched, 4);
    // Verify cursor was passed on subsequent calls
    assert.match(calls[1].url, /page=cursor-2/);
    assert.match(calls[2].url, /page=cursor-3/);
  });

  it('handles 90+ day range across many pages without OOM or truncation', async () => {
    // Simulate 90-day range broken into 4 pages of 23 days each (matches Anthropic's limit=31 cap).
    const days = [];
    for (let d = 1; d <= 90; d++) {
      const dt = new Date(`2026-04-01T00:00:00.000Z`);
      dt.setUTCDate(dt.getUTCDate() + (d - 1));
      days.push(dt.toISOString().slice(0, 10));
    }

    const usagePages = [];
    for (let p = 0; p < 4; p++) {
      const slice = days.slice(p * 23, (p + 1) * 23);
      const last = p === 3;
      usagePages.push(
        makeUsagePayload(
          slice.map((date) => ({
            date,
            results: [{ workspace: 'w1', model: 'm1', uncached: 1000, output: 500 }],
          })),
          last ? null : `cursor-${p + 1}`
        )
      );
    }

    const costPages = [];
    for (let p = 0; p < 4; p++) {
      const slice = days.slice(p * 23, (p + 1) * 23);
      const last = p === 3;
      costPages.push(
        makeCostPayload(
          slice.map((date) => ({
            date,
            results: [{ workspace: 'w1', amount: 1.5 }],
          })),
          last ? null : `cost-cursor-${p + 1}`
        )
      );
    }

    const { fetch, calls } = makeScriptedFetch([...usagePages.map((p) => ({ status: 200, body: p })), ...costPages.map((p) => ({ status: 200, body: p }))]);

    const r = await runCollector({
      apiKey: 'sk-ant-admin-test',
      from: '2026-04-01',
      to: '2026-06-29', // 90 days inclusive
      fetch,
    });

    assert.equal(r.ok, true);
    assert.equal(r.rows.length, 90, 'one row per day');
    assert.equal(r.meta.pages_fetched, 8, '4 usage pages + 4 cost pages');
    assert.equal(calls.length, 8);

    // Verify costs were distributed (each row has cost_usd > 0).
    const withCost = r.rows.filter((row) => row.cost_usd != null && row.cost_usd > 0);
    assert.equal(withCost.length, 90);

    // Sanity: total cost equals sum of all cost_report amounts (90 * 1.5 = 135).
    const totalCost = r.rows.reduce((s, row) => s + (row.cost_usd ?? 0), 0);
    assert.ok(Math.abs(totalCost - 90 * 1.5) < 1e-6, `totalCost=${totalCost}, expected ~135`);
  });

  it('stops when next_page is null even if results array is non-empty', async () => {
    const page1 = makeUsagePayload(
      [{ date: '2026-04-01', results: [{ workspace: 'w1', model: 'm1', uncached: 100, output: 50 }] }],
      null
    );
    const { fetch, calls } = makeScriptedFetch([
      { status: 200, body: page1 },
      { status: 200, body: makeCostPayload([]) },
    ]);
    await runCollector({
      apiKey: 'sk-ant-admin-test',
      from: '2026-04-01',
      to: '2026-04-01',
      fetch,
    });
    assert.equal(calls.length, 2, 'one page each, no extra fetches');
  });
});
