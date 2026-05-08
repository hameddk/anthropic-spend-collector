import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  runCollector,
  AnthropicSpendError,
  AnthropicSpendConfigError,
  AnthropicSpendAuthError,
  AnthropicSpendRateLimitError,
  AnthropicSpendApiError,
} from '../src/index.js';
import { makeScriptedFetch } from './_helpers.js';

describe('error class hierarchy', () => {
  it('all extend AnthropicSpendError and Error', () => {
    assert.ok(new AnthropicSpendConfigError('x') instanceof AnthropicSpendError);
    assert.ok(new AnthropicSpendAuthError('x') instanceof AnthropicSpendError);
    assert.ok(new AnthropicSpendRateLimitError('x') instanceof AnthropicSpendError);
    assert.ok(new AnthropicSpendApiError('x') instanceof AnthropicSpendError);
    assert.ok(new AnthropicSpendError('x') instanceof Error);
  });
});

describe('runCollector — config validation', () => {
  it('returns errorType=config when args missing', async () => {
    const r = await runCollector();
    assert.equal(r.ok, false);
    assert.equal(r.errorType, 'config');
  });

  it('returns errorType=config when apiKey missing', async () => {
    const r = await runCollector({ from: '2026-04-01', to: '2026-04-02' });
    assert.equal(r.errorType, 'config');
  });

  it('rejects standard inference keys (sk-ant-api-) with explicit hint', async () => {
    const r = await runCollector({
      apiKey: 'sk-ant-api-something',
      from: '2026-04-01',
      to: '2026-04-02',
    });
    assert.equal(r.errorType, 'config');
    assert.match(r.error, /sk-ant-admin/);
  });

  it('rejects malformed dates', async () => {
    const r = await runCollector({
      apiKey: 'sk-ant-admin-x',
      from: '2026/04/01',
      to: '2026-04-02',
    });
    assert.equal(r.errorType, 'config');
  });

  it('rejects from > to', async () => {
    const r = await runCollector({
      apiKey: 'sk-ant-admin-x',
      from: '2026-04-10',
      to: '2026-04-01',
    });
    assert.equal(r.errorType, 'config');
  });

  it('returns errorType=config when fetch unavailable', async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = undefined;
    try {
      const r = await runCollector({
        apiKey: 'sk-ant-admin-x',
        from: '2026-04-01',
        to: '2026-04-02',
      });
      assert.equal(r.errorType, 'config');
    } finally {
      globalThis.fetch = orig;
    }
  });
});
