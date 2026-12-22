import { createHash } from 'node:crypto';

const mutations = new Set(['update_memory', 'propose_learning', 'complete_onboarding', 'workspace_write', 'workspace_edit', 'workspace_move', 'workspace_delete']);
const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, child]) => [k, canonical(child)])) : v;

export function learningToolKey(runKey: string | undefined, name: string, args: unknown, callId: string) {
  if (!mutations.has(name)) return callId;
  const hash = createHash('sha256').update(JSON.stringify([name, canonical(args)])).digest('hex');
  return `codex:${runKey}:${hash}`;
}
