import { describe, expect, it } from 'vitest';
import { parseIngestResponse } from '../../src/config/remote-schema.js';

const rule = {
  id: 'r1',
  name: 'CPU',
  condition: { metric: 'cpu', operator: 'gt', threshold: 80, duration: 5 },
  is_enabled: true,
};
const key = { name: 'k', key_hash: 'abc', tools: ['list'], allowed_ips: [] };
const parseConfig = (config: unknown) => parseIngestResponse({ config, config_hash: 'hash' });

describe('parseIngestResponse', () => {
  it('reads a full response', () => {
    const config = { alert_rules: [rule], mcp: { enabled: true, keys: [key] } };
    expect(parseIngestResponse({ ok: true, has_commands: true, config, config_hash: 'h' })).toEqual(
      {
        hasCommands: true,
        subscriptionInactive: false,
        update: { config, hash: 'h' },
        problems: [],
      }
    );
  });

  it('accepts a response without optional fields', () => {
    expect(parseIngestResponse({ ok: true })).toEqual({
      hasCommands: false,
      subscriptionInactive: false,
      problems: [],
    });
    expect(parseIngestResponse({ config_hash: 'h' })?.update).toBeUndefined();
  });

  it('ignores fields it does not know', () => {
    const result = parseConfig({
      alert_rules: [{ ...rule, future: 1 }],
      mcp: { enabled: true, keys: [{ ...key, future: 1 }], future: 1 },
      future: {},
    });
    expect(result?.problems).toEqual([]);
    expect(result?.update?.config).toEqual({
      alert_rules: [rule],
      mcp: { enabled: true, keys: [key] },
    });
  });

  it.each([
    ['no mcp section', { alert_rules: [] }],
    ['no alert rules', { mcp: { enabled: false, keys: [] } }],
    ['an empty mcp section', { alert_rules: [], mcp: {} }],
    ['nothing', {}],
  ])('uses defaults for a config with %s', (_, config) => {
    const result = parseConfig(config);
    expect(result?.problems).toEqual([]);
    expect(result?.update?.config).toEqual({
      alert_rules: [],
      mcp: { enabled: false, keys: [] },
    });
  });

  it.each([null, undefined, [], 'text', 42])('rejects %j as a response', (body) => {
    expect(parseIngestResponse(body)).toBeNull();
  });

  it.each([
    'text',
    [],
    { mcp: null },
    { mcp: { enabled: 'yes' } },
    { mcp: { keys: {} } },
    { alert_rules: 'none' },
  ])('ignores the config %j but not the rest of the response', (config) => {
    const result = parseIngestResponse({ has_commands: true, config, config_hash: 'h' });
    expect(result).toMatchObject({ hasCommands: true, problems: ['project config'] });
    expect(result?.update).toBeUndefined();
  });

  it('ignores a config whose hash is not a string', () => {
    expect(parseIngestResponse({ config: {}, config_hash: 1 })?.update).toBeUndefined();
  });

  it('skips only the entries it cannot use', () => {
    const result = parseConfig({
      alert_rules: [
        null,
        {},
        { ...rule, condition: undefined },
        { ...rule, condition: { ...rule.condition, metric: 'future' } },
        rule,
      ],
      // Without a valid list of addresses a key could be used from everywhere
      mcp: { enabled: true, keys: [{ ...key, allowed_ips: undefined }, { ...key, tools: 1 }, key] },
    });
    expect(result?.update?.config).toEqual({
      alert_rules: [rule],
      mcp: { enabled: true, keys: [key] },
    });
    expect(result?.problems).toEqual(['4 alert rule(s)', '2 MCP key(s)']);
  });
});
