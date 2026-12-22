import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { LearningProviderError, localProviderTimeoutMs } from './learning-provider.js';

const allowed = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'CLAUDE_CONFIG_DIR'];
const unavailable = () => new LearningProviderError('CLAUDE_UNAVAILABLE', 'Claude Code could not start. Check the local installation and CLAUDE_BIN.');
const failed = () => new LearningProviderError('CLAUDE_FAILED', 'Claude Code stopped before finishing. Retry this request.');

export function createClaudeCli(env: NodeJS.ProcessEnv, cwd: string) {
  const childEnv: NodeJS.ProcessEnv = {
    ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', MAX_MCP_OUTPUT_TOKENS: '100000',
  };
  for (const key of allowed) childEnv[key] = env[key] ?? process.env[key];
  const binary = env.CLAUDE_BIN || 'claude';
  const controller = new AbortController();

  async function run(args: string[], input: unknown, onEvent: (event: unknown) => void | Promise<void>, stop?: AbortSignal) {
    const signal = stop ? AbortSignal.any([controller.signal, stop]) : controller.signal;
    await mkdir(cwd, { recursive: true, mode: 0o700 }).catch(() => { throw unavailable(); });
    if (signal.aborted) throw failed();
    const child = spawn(binary, args, { cwd, detached: true, env: childEnv, stdio: ['pipe', 'pipe', 'ignore'] });
    const kill = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
    };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; kill(); }, localProviderTimeoutMs);
    timer.unref();
    process.once('exit', kill);
    signal.addEventListener('abort', kill, { once: true });
    const closed = new Promise<number | null>(resolve => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    child.stdin.end(input === undefined ? '' : JSON.stringify(input) + '\n');
    try {
      const document: string[] = [];
      for await (const line of lines) {
        if (!line.trim()) continue;
        if (input === undefined) document.push(line);
        else await onEvent(JSON.parse(line));
      }
      const code = await closed;
      if (timedOut) throw new LearningProviderError('CLAUDE_TIMEOUT', 'Claude took too long to respond. Retry this request.');
      if (!child.pid) throw unavailable();
      if (document.length) await onEvent(JSON.parse(document.join('\n')));
      if (code !== 0 || signal.aborted) throw failed();
    } catch (error) {
      if (error instanceof SyntaxError) throw failed();
      throw error;
    } finally {
      clearTimeout(timer);
      process.removeListener('exit', kill);
      signal.removeEventListener('abort', kill);
      kill();
      lines.close();
      await closed;
    }
  }
  return { run, close: () => controller.abort() };
}
