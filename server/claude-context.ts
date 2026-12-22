import { lstat, readdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface ClaudeContext {
  type: 'ari_claude_context'; version: 1; sessionId: string; supersededSessionId?: string;
  inputTokens: number; replaced?: unknown[];
}

export const sessionId = (id: unknown): id is string =>
  typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);

export function isClaudeContext(item: unknown): item is ClaudeContext {
  const marker = item as Partial<ClaudeContext> | null;
  return marker?.type === 'ari_claude_context' && marker.version === 1 && sessionId(marker.sessionId);
}

export async function sessionFile(id: string, env: NodeJS.ProcessEnv) {
  if (!sessionId(id)) return;
  const projects = join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'), 'projects');
  const missing = (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  };
  if (!(await lstat(projects).catch(missing))?.isDirectory()) return;
  for (const project of await readdir(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const file = join(projects, project.name, id + '.jsonl');
    if ((await lstat(file).catch(missing))?.isFile()) return file;
  }
}

export async function removeSupersededSession(marker: ClaudeContext, env: NodeJS.ProcessEnv) {
  const id = marker.supersededSessionId;
  if (!id || id === marker.sessionId) return;
  const file = await sessionFile(id, env);
  if (file) await unlink(file);
}
