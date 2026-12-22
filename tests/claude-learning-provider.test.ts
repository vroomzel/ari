import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createClaudeLearningProvider } from '../server/claude-learning-provider.js';
import { handover } from '../server/conversation-handover.js';
import type { LearningAgentRequest, LearningTool } from '../server/learning-provider.js';
import { createModelRuntime } from '../server/model-runtime.js';
import { StateStore } from '../server/state.js';

const fakeClaude = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), { spawn } = require('node:child_process');
const config = process.env.CLAUDE_CONFIG_DIR, args = process.argv.slice(2);
const scenario = JSON.parse(fs.readFileSync(path.join(config, 'scenario.json'), 'utf8'));
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const emit = event => process.stdout.write(JSON.stringify(event) + '\\n');
async function main() {
  if (args[0] === 'auth') return emit({ loggedIn: true, authMethod: scenario.authMethod || 'claude.ai' });
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const resume = flag('--resume'), session = flag('--session-id'), model = flag('--model');
  const promptFile = flag('--system-prompt-file'), configFile = flag('--mcp-config');
  const projects = path.join(config, 'projects', 'fake');
  if (resume && !fs.existsSync(path.join(projects, resume + '.jsonl'))) process.exit(1);
  if (session) { fs.mkdirSync(projects, { recursive: true }); fs.writeFileSync(path.join(projects, session + '.jsonl'), '{}'); }
  emit({ type: 'system', subtype: 'init', session_id: session, model: scenario.initModel || model,
    apiKeySource: scenario.apiKeySource || 'none', mcp_servers: [{ name: 'ari_workspace', status: 'connected' }] });
  const toolResults = [];
  if (scenario.tools) {
    const server = JSON.parse(fs.readFileSync(configFile, 'utf8')).mcpServers.ari_workspace;
    const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = require('node:readline').createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    for (const [name, toolArgs] of scenario.tools) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: toolArgs } }) + '\\n');
      toolResults.push(JSON.parse((await lines.next()).value).result.content[0].text);
    }
    child.stdin.end();
  }
  fs.appendFileSync(path.join(config, 'log.jsonl'), JSON.stringify({ args, resume, session, input, toolResults, cwd: process.cwd(),
    secrets: Object.keys(process.env).filter(key => key.startsWith('ANTHROPIC')),
    prompt: fs.readFileSync(promptFile, 'utf8'), promptFile, modes: [promptFile, configFile].map(file => fs.statSync(file).mode & 0o777) }) + '\\n');
  if (scenario.crash) process.exit(1);
  if (scenario.limit) emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 2000000000 } });
  const error = scenario.limit ? 'rate_limit' : scenario.unknownModel ? 'model_not_found' : undefined;
  if (error) {
    emit({ type: 'assistant', error, message: { model: '<synthetic>', content: [] } });
    return emit({ type: 'result', subtype: 'success', is_error: true, result: error, api_error_status: scenario.limit ? 429 : 404 });
  }
  emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } } });
  emit({ type: 'assistant', message: { model, content: [{ type: 'text', text: 'Hello' }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, structured_output: flag('--json-schema') ? { answer: 'yes' } : undefined,
    usage: { iterations: [{ input_tokens: 900 }, { input_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 4 }] } });
}
main();
`;

const tool = (name: string): LearningTool => ({ type: 'function', name, description: name, parameters: { type: 'object', properties: {} } });

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ari-claude-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'claude.cjs'), config = join(dir, 'config'), cwd = join(dir, 'workspace');
  await mkdir(config);
  await writeFile(bin, fakeClaude);
  await chmod(bin, 0o755);
  const env = { CLAUDE_BIN: bin, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: 'secret-key', ANTHROPIC_AUTH_TOKEN: 'secret-token' };
  const scenario = (value: object = {}) => writeFile(join(config, 'scenario.json'), JSON.stringify(value));
  await scenario();
  const provider = () => {
    const created = createClaudeLearningProvider({ env, cwd });
    t.after(() => created.close!());
    return created;
  };
  const log = async () => (await readFile(join(config, 'log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const file = (id: string) => join(config, 'projects', 'fake', id + '.jsonl');
  return { dir, env, cwd, scenario, provider, log, file };
}

const request = (extra: Partial<LearningAgentRequest> = {}): LearningAgentRequest => ({
  instructions: 'private learner notes', input: [{ role: 'user', content: 'Hi' }], tools: [], runKey: 'run-1',
  executeTool: async () => ({ ok: true }), ...extra,
});
const followUp = (context: unknown[]) => [...context, { role: 'user', content: 'Next' }];
const marker = (result: { context?: unknown[] }) => result.context![0] as { sessionId: string; supersededSessionId?: string; inputTokens: number };

test('runs fork the last completed session and remove only the superseded file', async t => {
  const { provider, log, file, cwd, scenario } = await setup(t);
  const claude = provider();
  const first = await claude.run(request());
  assert.equal(first.text, 'Hello');
  assert.equal(first.inputTokens, 10);
  const unrelated = file('11111111-1111-4111-8111-111111111111');
  await writeFile(unrelated, '{}');
  const second = await claude.run(request({ input: followUp(first.context!) }));
  assert.equal(marker(second).supersededSessionId, marker(first).sessionId);
  assert.notEqual(marker(second).sessionId, marker(first).sessionId);

  await scenario({ crash: true });
  await assert.rejects(claude.run(request({ input: followUp(second.context!) })), { code: 'CLAUDE_FAILED' });
  await scenario();
  await claude.run(request({ input: followUp(second.context!) }));

  const calls = await log();
  assert.deepEqual(calls.map(call => call.resume), [undefined, marker(first).sessionId, marker(second).sessionId, marker(second).sessionId]);
  assert.equal(calls[0].session, marker(first).sessionId);
  assert.ok(calls[1].args.includes('--fork-session'));
  assert.equal(existsSync(file(marker(first).sessionId)), false);
  assert.ok(existsSync(file(marker(second).sessionId)));
  assert.ok(existsSync(unrelated));

  assert.equal(calls[0].cwd, cwd);
  assert.equal(calls[0].prompt, 'private learner notes');
  assert.ok(!calls[0].args.join(' ').includes('private learner notes'));
  assert.deepEqual(calls[0].modes, [0o600, 0o600]);
  assert.equal(existsSync(dirname(calls[0].promptFile)), false);
  assert.deepEqual(calls[0].secrets, []);
});

test('tools run through the bridge, keep their key on retry and are limited', async t => {
  const { provider, log, scenario } = await setup(t);
  const claude = provider(), keys: string[] = [];
  const withTools = () => request({ tools: [tool('update_memory'), tool('search_history')],
    executeTool: async (_name, _args, key) => { keys.push(key); return { saved: 'noted' }; } });
  await scenario({ tools: [['update_memory', { content: 'x' }]], crash: true });
  await assert.rejects(claude.run(withTools()), { code: 'CLAUDE_FAILED' });
  await scenario({ tools: [['update_memory', { content: 'x' }]] });
  await claude.run(withTools());
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.deepEqual((await log())[1].toolResults, ['{"saved":"noted"}']);

  keys.length = 0;
  await scenario({ tools: Array.from({ length: 33 }, () => ['search_history', {}]) });
  await assert.rejects(claude.run(withTools()), { code: 'TOOL_LIMIT' });
  assert.equal(keys.length, 32);
});

test('structured output returns JSON without streaming', async t => {
  const { provider, log } = await setup(t);
  const streamed: string[] = [];
  const result = await provider().run(request({ ephemeral: true, onText: delta => { streamed.push(delta); },
    outputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { answer: { type: 'string' } } } }));
  assert.deepEqual(JSON.parse(result.text), { answer: 'yes' });
  assert.deepEqual(streamed, []);
  assert.equal(result.context, undefined);
  const [{ args }] = await log();
  assert.equal(JSON.parse(args[args.indexOf('--json-schema') + 1]).$schema, undefined);
});

test('login, plan and model problems are reported without falling back', async t => {
  const { provider, scenario } = await setup(t);
  for (const [problem, code] of [
    [{ authMethod: 'api_key' }, 'CLAUDE_AUTH'], [{ apiKeySource: 'ANTHROPIC_API_KEY' }, 'CLAUDE_AUTH'],
    [{ limit: true }, 'CLAUDE_LIMIT'], [{ unknownModel: true }, 'CLAUDE_MODEL'], [{ initModel: 'claude-other' }, 'CLAUDE_MODEL'],
  ] as const) {
    await scenario(problem);
    await assert.rejects(provider().run(request()), { code }, JSON.stringify(problem));
  }
});

test('switching providers rebuilds the saved conversation around the current message', async t => {
  const { dir, env, log, file } = await setup(t);
  const dbPath = join(dir, 'state.sqlite'), store = new StateStore(dbPath);
  t.after(() => store.close());
  const createdAt = new Date().toISOString();
  let photo = '';
  await store.updateLearning(d => {
    photo = store.saveSnapshot('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==');
    const message = (id: string, role: 'user' | 'assistant', content: string, snapshotIds?: string[]) =>
      d.messages.push({ id, role, content, createdAt, status: 'complete', ...(snapshotIds ? { snapshotIds } : {}) });
    message('u1', 'user', 'Earlier question', [photo]);
    message('a1', 'assistant', 'Earlier answer');
    message('a2', 'assistant', '');
    message('u2', 'user', 'Current question');
    d.runs.push({ id: 'run-1', requestId: 'u2', messageId: 'u2', status: 'running', kind: 'chat', createdAt, updatedAt: createdAt });
  });
  const runtime = createModelRuntime(store, dbPath, { ...env, ARI_MAIN_PROVIDER: 'claude', ARI_AI_PROVIDER: 'claude' });
  t.after(() => runtime.close());
  const current = { role: 'user', content: 'Current question' };
  const note = `Earlier question\n[Saved message ID: u1; photo IDs in order: ${photo}]`;
  const codex = { type: 'ari_codex_context', version: 1, threadId: 'thread', state: 'complete', inputTokens: 1, tools: [], messages: [] };
  const missing = { type: 'ari_claude_context', version: 1, sessionId: '22222222-2222-4222-8222-222222222222', inputTokens: 1 };

  for (const previous of [codex, missing]) {
    const result = await runtime.learningProvider!.run(request({ input: [previous, current] }));
    assert.deepEqual((result.context![0] as { replaced: unknown[] }).replaced, [previous]);
    const sent = (await log()).at(-1);
    assert.equal(sent.resume, undefined);
    assert.deepEqual(sent.input.message.content.map((part: { text: string }) => part.text), [
      `<saved_conversation>\nuser: ${note}\nassistant: Earlier answer\n</saved_conversation>\n\n`, 'Current question',
    ]);
  }

  const claude = { ...missing, sessionId: '33333333-3333-4333-8333-333333333333' };
  await mkdir(dirname(file(claude.sessionId)), { recursive: true });
  await writeFile(file(claude.sessionId), '{}');
  const rebuilt = await handover(store, request({ input: [claude, current] }), 'codex', env);
  assert.deepEqual(rebuilt.input, [{ role: 'user', content: note }, { role: 'assistant', content: 'Earlier answer' }, current]);
  assert.deepEqual(rebuilt.replaced, [claude]);
});
