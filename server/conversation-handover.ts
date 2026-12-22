import type { MainMessage } from '../shared/learning.js';
import { photoMessage } from './chat-photos.js';
import { isClaudeContext, sessionFile } from './claude-context.js';
import { isCodexLearningContext } from './codex-learning-provider.js';
import { LearningProviderError, type LearningAgentRequest } from './learning-provider.js';
import type { StateStore } from './state.js';

const transcriptLimit = 400_000;

export function savedConversation(messages: { role: string; content: string }[]) {
  const lines: string[] = [];
  let length = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const { role, content } = messages[index];
    const line = `${role}: ${content}\n`;
    if (length + line.length > transcriptLimit) {
      lines.push('Earlier messages are available through search_history and fetch_history.\n');
      break;
    }
    lines.push(line);
    length += line.length;
  }
  return `<saved_conversation>\n${lines.reverse().join('')}</saved_conversation>\n\n`;
}

function savedText({ id, content, snapshotIds }: MainMessage) {
  return snapshotIds?.length
    ? `${content || 'Please look at these photos.'}\n[Saved message ID: ${id}; photo IDs in order: ${snapshotIds.join(', ')}]`
    : content;
}

export async function handover(store: StateStore, request: LearningAgentRequest, provider: string, env: NodeJS.ProcessEnv) {
  if (request.ephemeral) return request;
  const claude = request.input.find(isClaudeContext);
  const codex = request.input.find(isCodexLearningContext);
  if (claude) {
    if (provider === 'claude' && await sessionFile(claude.sessionId, env)) return request;
  } else if (provider !== 'claude' || (!codex && request.input.length <= 1)) return request;

  const data = await store.readLearning();
  const run = data.runs.find(run => run.id === request.runKey);
  const index = data.messages.findIndex(message => message.id === run?.messageId && message.role === 'user');
  if (index < 0) throw new LearningProviderError('CONTEXT_MISSING', 'Ari could not find the saved learner message. The original conversation is preserved.');
  const message = data.messages[index];
  const current = message.snapshotIds?.length
    ? photoMessage(store, savedText(message), message.snapshotIds)
    : { role: 'user', content: message.content };
  const history = data.messages.slice(0, index).filter(earlier => earlier.content || earlier.snapshotIds?.length)
    .map(earlier => ({ role: earlier.role, content: savedText(earlier) }));
  const marker = claude ?? codex;
  return { ...request, input: [...history, current], resumeText: undefined, replaced: marker ? [marker] : undefined };
}
