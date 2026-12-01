// The setup command writes the agent entry only when it changed (entryHolds). n8n's public API stores a node's keys in
// another order than the template, so the comparison must not depend on key order (regression run, upgrade journey).
import { describe, expect, it } from 'vitest';
import { entryHolds, loadEntryTemplate } from '../setup/entry.mjs';

const reverseKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(reverseKeys)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).reverse().map((k) => [k, reverseKeys((v as Record<string, unknown>)[k])])) : v;

describe('entryHolds', () => {
  const t = loadEntryTemplate();
  it('holds the same nodes, connections and settings whatever the order of their keys', () => {
    const stored = { active: true, nodes: reverseKeys(t.nodes), connections: reverseKeys(t.connections), settings: reverseKeys(t.settings) };
    expect(entryHolds(stored, t.nodes, t.connections, t.settings)).toBe(true);
  });
  it('does not hold a changed value, an unpublished entry, or a reordered list', () => {
    const changed = structuredClone(t.nodes);
    changed[0].name = `${changed[0].name} (changed)`;
    expect(entryHolds({ active: true, nodes: t.nodes, connections: t.connections, settings: t.settings }, changed, t.connections, t.settings)).toBe(false);
    expect(entryHolds({ active: false, nodes: t.nodes, connections: t.connections, settings: t.settings }, t.nodes, t.connections, t.settings)).toBe(false);
    expect(entryHolds({ active: true, nodes: [...t.nodes].reverse(), connections: t.connections, settings: t.settings }, t.nodes, t.connections, t.settings)).toBe(false);
  });
});
