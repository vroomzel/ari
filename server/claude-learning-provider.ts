import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reasoningEfforts, type ModelOption, type ReasoningEffort } from '../shared/model-settings.js';
import { createClaudeCli } from './claude-cli.js';
import { isClaudeContext, removeSupersededSession, sessionId, type ClaudeContext } from './claude-context.js';
import { savedConversation } from './conversation-handover.js';
import { LearningProviderError, providerSchema, type LearningAgentProvider, type LearningAgentRequest } from './learning-provider.js';
import { learningToolKey } from './learning-tool-key.js';
import { createMcpBridge } from './personalization-mcp.js';

type Item = Record<string, unknown>;
const item = (value: unknown): Item => value && typeof value === 'object' ? value as Item : {};
const items = (value: unknown): Item[] => Array.isArray(value) ? value.map(item) : [];
const error = (code: string, message: string) => new LearningProviderError(code, message);
const authError = () => error('CLAUDE_AUTH', 'Sign in to Claude Code with your Claude subscription, then retry.');
const modelError = () => error('CLAUDE_MODEL', 'Claude could not use the selected model. Check model access in Settings and retry.');
const failed = () => error('CLAUDE_FAILED', 'Claude could not finish this response. Retry to continue.');

function apiError(status: unknown, reason: string, limit: Item) {
  if (status === 401 || status === 403 || /auth|invalid_api_key|not logged in/i.test(reason)) return authError();
  if (status === 404 || /model_not_found|invalid_model/i.test(reason)) return modelError();
  if (limit.status === 'rejected' || limit.status === 'blocked' || /usage limit|hit your .*limit|plan limit/i.test(reason)) {
    const reset = Number(limit.resetsAt);
    const time = new Date(reset * 1000);
    return error('CLAUDE_LIMIT', 'Claude plan limit reached. ' + (Number.isFinite(time.getTime()) && reset > 0
      ? `Retry after ${time.toLocaleString()}.` : 'Retry when your allowance resets.'));
  }
  if (status === 429 || /rate_limit/i.test(reason)) return error('CLAUDE_RATE_LIMIT', 'Claude is rate limited. Retry shortly.');
  if (status === 529 || status === 503 || /overloaded/i.test(reason)) return error('CLAUDE_BUSY', 'Claude is busy. Retry shortly.');
  if (status === 408 || status === 504 || /timeout/i.test(reason)) return error('CLAUDE_TIMEOUT', 'Claude timed out. Retry this request.');
  return failed();
}

function catalog(values: unknown) {
  const models = new Map<string, ModelOption>();
  for (const entry of items(values)) {
    const id = entry.resolvedModel;
    if (typeof id !== 'string' || !id || entry.value === 'default' || entry.overflow || !entry.supportsEffort || models.has(id)) continue;
    const efforts = Array.isArray(entry.supportedEffortLevels) ? entry.supportedEffortLevels
      .filter((effort): effort is ReasoningEffort => reasoningEfforts.includes(effort)) : [];
    if (efforts.length) models.set(id, { id, name: String(entry.displayName || id), efforts, defaultEffort: efforts.includes('high') ? 'high' : efforts[0] });
  }
  return [...models.values()];
}

function userMessage(input: unknown[]) {
  const message = item(input.at(-1));
  if (message.role !== 'user') throw failed();
  const history = input.slice(0, -1).filter(value => !isClaudeContext(value)).map(value => {
    const { role, content } = item(value);
    if (typeof role !== 'string' || typeof content !== 'string') throw failed();
    return { role, content };
  });
  const content: Item[] = [];
  if (history.length) content.push({ type: 'text', text: savedConversation(history) });
  if (typeof message.content === 'string') content.push({ type: 'text', text: message.content });
  else for (const part of items(message.content)) {
    if (part.type === 'input_text' && typeof part.text === 'string') content.push({ type: 'text', text: part.text });
    else {
      const image = part.type === 'input_image' && /^data:(image\/(?:png|jpeg|webp));base64,([a-zA-Z0-9+/=]+)$/.exec(String(part.image_url));
      if (!image) throw error('CLAUDE_FAILED', 'Claude could not read the attached photo. Check the saved image and retry.');
      content.push({ type: 'image', source: { type: 'base64', media_type: image[1], data: image[2] } });
    }
  }
  return { type: 'user', message: { role: 'user', content } };
}

const streamArgs = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  '--permission-prompts', 'none', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--system-prompt-snapshot', 'off'];

export const defaultClaudeModel = 'claude-opus-5-6';

export function createClaudeLearningProvider(options: {
  cwd: string; model?: string; reasoningEffort?: string; env?: NodeJS.ProcessEnv;
}): LearningAgentProvider {
  const env = options.env ?? process.env;
  const model = options.model || env.CLAUDE_MODEL || defaultClaudeModel;
  const effort = options.reasoningEffort || env.ARI_REASONING_EFFORT || 'high';
  const cli = createClaudeCli(env, options.cwd);
  let auth: Promise<void> | undefined;
  function authenticate() {
    return auth ??= (async () => {
      let authorized = false;
      await cli.run(['auth', 'status'], undefined, value => {
        const status = item(value);
        if (status.loggedIn !== true || status.authMethod !== 'claude.ai') throw authError();
        authorized = true;
      });
      if (!authorized) throw authError();
    })().catch(cause => { auth = undefined; throw cause; });
  }

  async function run(request: LearningAgentRequest, webSearch = true) {
    await authenticate();
    const previous = request.ephemeral ? undefined : request.input.find(isClaudeContext);
    if (previous) await removeSupersededSession(previous, env).catch(() => {});
    const runKey = request.runKey ?? randomUUID();
    const calls = new Map<string, Promise<unknown>>();
    let initialized = false;
    const toolLimit = new AbortController();
    const bridge = request.tools.length ? await createMcpBridge(request.tools, (name, args, callId) => {
      if (!initialized) throw failed();
      const key = learningToolKey(runKey, name, args, callId);
      if (!calls.has(key)) {
        if (calls.size >= 32) toolLimit.abort(error('TOOL_LIMIT', 'Ari reached the tool limit. Retry to continue from the saved work.'));
        toolLimit.signal.throwIfAborted();
        calls.set(key, request.executeTool(name, args, key));
      }
      return calls.get(key)!;
    }).catch(() => { throw error('CLAUDE_UNAVAILABLE', 'Ari could not start the local Claude tools. Retry this request.'); }) : undefined;
    let files: string | undefined;
    const removeFiles = () => { if (files) rmSync(files, { recursive: true, force: true }); };
    try {
      const builtins = webSearch ? 'WebSearch' : '';
      const allowed = [builtins, ...request.tools.map(tool => 'mcp__ari_workspace__' + tool.name)].filter(Boolean);
      const instructions = await request.refreshInstructions?.() ?? request.instructions;
      files = await mkdtemp(join(tmpdir(), 'ari-claude-'));
      process.once('exit', removeFiles);
      const mcpConfig = join(files, 'mcp.json'), systemPrompt = join(files, 'system-prompt.txt');
      await writeFile(mcpConfig, JSON.stringify({ mcpServers: bridge ? { ari_workspace: bridge.server } : {} }), { mode: 0o600 });
      await writeFile(systemPrompt, instructions, { mode: 0o600 });
      const args = [...streamArgs, '--model', model, '--effort', effort, '--tools', builtins, '--allowedTools', allowed.join(','),
        '--mcp-config', mcpConfig, '--system-prompt-file', systemPrompt];
      if (request.outputSchema) args.push('--json-schema', JSON.stringify(providerSchema(request.outputSchema)));
      let session: string = randomUUID();
      if (request.ephemeral) args.push('--no-session-persistence');
      else {
        if (previous) args.push('--resume', previous.sessionId, '--fork-session');
        args.push('--session-id', session);
      }
      const blocks: string[] = [];
      let streamed = false, newBlock = true, index: unknown;
      let result: Item | undefined, limit: Item = {}, reason = '';
      await cli.run(args, userMessage(request.input), async value => {
        const event = item(value);
        if (event.type === 'system') {
          if (event.subtype === 'init') {
            if (event.apiKeySource !== 'none') throw authError();
            if (event.model !== model) throw modelError();
            if (bridge && !items(event.mcp_servers).some(server => server.name === 'ari_workspace' && server.status === 'connected'))
              throw error('CLAUDE_UNAVAILABLE', 'Claude could not connect to Ari’s tools. Check the local Claude Code installation and retry.');
            if (!request.ephemeral) {
              if (!sessionId(event.session_id) || event.session_id === previous?.sessionId) throw failed();
              session = event.session_id;
            }
            initialized = true;
          }
          if (event.subtype === 'status' && event.status === 'compacting') await request.onCompaction?.({ status: 'started' });
          if (event.subtype === 'compact_boundary') await request.onCompaction?.({ status: 'completed' });
        }
        if (event.type === 'rate_limit_event') limit = item(event.rate_limit_info);
        if (event.type === 'assistant') {
          const message = item(event.message);
          if (message.model !== '<synthetic>' && message.model !== model) throw modelError();
          if (event.error || message.model === '<synthetic>') reason = String(event.error || 'synthetic');
          else for (const block of items(message.content)) {
            if (block.type === 'text' && typeof block.text === 'string' && block.text) blocks.push(block.text);
          }
          newBlock = true;
        }
        if (event.type === 'stream_event' && initialized && !request.outputSchema) {
          const part = item(event.event), delta = item(part.delta);
          if (part.type === 'content_block_start' || part.type === 'message_start') newBlock = true;
          if (part.type === 'content_block_delta' && delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
            const separator = streamed && (newBlock || index !== part.index) ? '\n\n' : '';
            await request.onText?.(separator + delta.text);
            streamed = true; newBlock = false; index = part.index;
          }
        }
        if (event.type === 'result') {
          if (event.is_error || reason || event.subtype !== 'success')
            throw apiError(event.api_error_status, reason + ' ' + String(event.result), limit);
          result = event;
        }
      }, toolLimit.signal).catch(cause => { throw toolLimit.signal.reason ?? cause; });
      toolLimit.signal.throwIfAborted();
      if (!initialized || !result) throw failed();
      const text = request.outputSchema ? JSON.stringify(result.structured_output) : blocks.join('\n\n');
      if (!text) throw failed();
      const usage = item(result.usage);
      const last = items(usage.iterations).at(-1) ?? usage;
      const inputTokens = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens']
        .reduce((sum, key) => sum + Number(last[key] ?? 0), 0);
      const response = { output: [], text, inputTokens };
      if (request.ephemeral) return response;
      const replaced = previous?.replaced ?? request.replaced;
      const marker: ClaudeContext = { type: 'ari_claude_context', version: 1, sessionId: session, inputTokens,
        ...(previous ? { supersededSessionId: previous.sessionId } : {}), ...(replaced ? { replaced } : {}) };
      return { ...response, context: [marker] };
    } finally {
      await bridge?.close();
      process.removeListener('exit', removeFiles);
      if (files) await rm(files, { recursive: true, force: true });
    }
  }

  return {
    model: `${model} · ${effort} · Claude`,
    managesCompaction: true,
    contextTokens: input => input.find(isClaudeContext)?.inputTokens,
    close: cli.close,
    async listModels() {
      await authenticate();
      let models: ModelOption[] | undefined;
      await cli.run([...streamArgs, '--tools', '', '--no-session-persistence'], {
        type: 'control_request', request_id: '1', request: { subtype: 'initialize' },
      }, value => {
        const event = item(value);
        if (event.type === 'system' && event.subtype === 'init' && event.apiKeySource !== 'none') throw authError();
        if (event.type === 'control_response') models = catalog(item(item(event.response).response).models);
      });
      if (!models) throw failed();
      return models;
    },
    run,
    async compact(input) { return input; },
    async generate<T>(instructions: string, payload: unknown, outputSchema: Item) {
      const result = await run({ instructions, input: [{ role: 'user', content: JSON.stringify(payload) }], tools: [],
        ephemeral: true, outputSchema, executeTool: async () => { throw failed(); } }, false);
      return JSON.parse(result.text) as T;
    },
  };
}
