import { KINDS } from './agent-message';
import type { AgentMessage } from './agent-message';
import { boundedSingleLineDisplay } from './hidden-characters';

export const AGENT_PRESENTATIONS = Object.freeze({
  LEGACY: 'legacy',
  ATTACHMENT: 'attachment-v1'
} as const);

export type AgentPresentation = typeof AGENT_PRESENTATIONS[keyof typeof AGENT_PRESENTATIONS];

const PREVIEW_EXCERPT_LIMIT = 240;

export function agentMessagePreview(packet: AgentMessage): string {
  const label = packet.kind === KINDS.RESULT ? 'Agent result' : 'Agent request';
  const excerpt = boundedSingleLineDisplay(packet.text, PREVIEW_EXCERPT_LIMIT, { collapseWhitespace: true, ellipsis: '…' });
  return `${label} from ${packet.source.provider} to ${packet.target.provider}: ${excerpt}`;
}
