import * as path from 'node:path';
import type { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CLAUDE_PICKUP_ACKNOWLEDGMENT } from '../acknowledgment/pickup';
import { DIRECT_POST_FILE_LIMITS } from '../direct-post-file';
import type { ClaudeDefaultMcp, ClaudeDefaultMcpState, ClaudeNativeReplyInput } from './channel-contracts';

const { recordNativeAcknowledgment } = require('../acknowledgment') as typeof import('../acknowledgment');
const requireInstalled = require;
const tableImageCommand = JSON.stringify([
  process.execPath, path.resolve(__dirname, '../../src/cli.js'), 'table-image',
  '--input-file', 'INPUT.json', '--output-file', 'OUTPUT.png'
]);

export const DISCORD_FORMATTING_NOTE =
  'When you write for Discord, format the answer so it scans on a phone. ' +
  'Discord renders headings, bold, italics, lists, quotes, code blocks, small -# subtext lines and masked links, but not markdown tables. Never send markdown table syntax. ' +
  'Put a table up to 36 characters wide in a code block. For a wider table, substitute your input and output paths and run this command with argument boundaries preserved.\n' +
  `${tableImageCommand}\n` +
  'Use a UTF-8 JSON object containing header (an array of strings), rows (an array of string arrays) and optional title (a string). Attach the PNG and put the main finding in the text above it. ' +
  'Lead a long answer with what the reader needs, the decision, the finding or the ask, in a few formatted lines: bold the line that matters most, keep lists short, use headings only where they help a reader find things, and put commands and ids in code formatting. ' +
  'Put file paths, links and other record-keeping at the end, not the start. ' +
  'Send a long document as a file attachment instead of pasting it, and open the file with that same summary, because Discord previews only its first lines.';
const CHANNEL_ATTACHMENT_NOTE =
  "When the operator should read a local file, attach it with the reply tool's files list instead of pasting its local path, which opens nothing on a phone.";

// Only paths the session lists become attachments, and a relative one would resolve against this server's directory, not the session's.
function prepareReplyFiles(state: ClaudeDefaultMcpState, reply: ClaudeNativeReplyInput & { text: string }, files: unknown): unknown {
  if (!Array.isArray(files) || files.some(file => typeof file !== 'string' || !path.isAbsolute(file))) {
    throw new Error('reply files must be a list of absolute paths');
  }
  if (typeof state.prepareNativeReplyFile !== 'function') throw new Error('reply files are unavailable');
  return state.prepareNativeReplyFile({ ...reply, stateDir: path.dirname(state.dbPath), sourcePath: files, caption: reply.text });
}

export function createDefaultMcp({ nativeId, state }: { nativeId: string; state: ClaudeDefaultMcpState }): ClaudeDefaultMcp<StdioServerTransport> {
  const { Server } = requireInstalled('@modelcontextprotocol/sdk/server/index.js') as {
    Server: new (...args: ConstructorParameters<typeof import('@modelcontextprotocol/sdk/server/index.js').Server>) => ClaudeDefaultMcp<StdioServerTransport>;
  };
  const { StdioServerTransport } = requireInstalled('@modelcontextprotocol/sdk/server/stdio.js') as {
    StdioServerTransport: new () => StdioServerTransport;
  };
  const { ListToolsRequestSchema, CallToolRequestSchema } = requireInstalled('@modelcontextprotocol/sdk/types.js') as {
    ListToolsRequestSchema: typeof import('@modelcontextprotocol/sdk/types.js').ListToolsRequestSchema;
    CallToolRequestSchema: typeof import('@modelcontextprotocol/sdk/types.js').CallToolRequestSchema;
  };
  const mcp = new Server(
    { name: 'discord-surface-claude-channel', version: '0.1.0' },
    {
      capabilities: { experimental: { 'claude/channel': {} }, tools: {} },
      instructions: 'This channel is explicitly opted in by the native Claude session. For each event, call acknowledge at pickup. ' +
        `${CLAUDE_PICKUP_ACKNOWLEDGMENT} ` +
        "After the acknowledgment branch, follow the event's kind-specific instructions exactly. Do not assume a reply, completion, or consume action from this initialization text. Do not attach, resume, or start another session. " +
        `${DISCORD_FORMATTING_NOTE} ${CHANNEL_ATTACHMENT_NOTE}`
    }
  );
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
      name: 'acknowledge',
      description: 'Record that this native owner received the exact Discord message, without claiming completion.',
      inputSchema: { type: 'object', properties: { messageId: { type: 'string' }, generation: { type: 'integer', minimum: 1 } },
        required: ['messageId', 'generation'], additionalProperties: false }
    }, {
      name: 'reply',
      description: 'Persist the final answer for the exact Discord message and ownership generation.',
      inputSchema: {
        type: 'object',
        properties: {
          messageId: { type: 'string' },
          generation: { type: 'integer', minimum: 1 },
          text: { type: 'string', minLength: 1, maxLength: 10000 },
          files: {
            type: 'array',
            description: 'Absolute paths of local files to send in the same message as the text, which must then fit one 2,000-character message. At most 10 files and 20 MiB together.',
            items: { type: 'string', minLength: 1 },
            minItems: 1,
            maxItems: DIRECT_POST_FILE_LIMITS.maxFiles
          }
        },
        required: ['messageId', 'generation', 'text'],
        additionalProperties: false
      }
    }]
  }));
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const args = params.arguments || {};
    if (params.name === 'acknowledge') {
      const result = recordNativeAcknowledgment(state, {
        provider: 'claude',
        messageId: args.messageId as string,
        nativeId,
        generation: args.generation as number
      });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }
    if (params.name !== 'reply') throw new Error('unknown Claude channel tool');
    const reply = { provider: 'claude' as const, messageId: args.messageId as string, nativeId, generation: args.generation as number };
    const message = args.files === undefined ? null : state.getMessage(reply.messageId);
    const fileManifest = args.files === undefined || (message && state.deletedDecisionEvidenceTarget?.(message))
      ? null : prepareReplyFiles(state, { ...reply, text: args.text as string }, args.files);
    const result = state.recordNativeReply({ ...reply, text: args.text as string, ...(fileManifest ? { fileManifest } : {}) });
    return { content: [{ type: 'text', text: result.detail ?? (result.duplicate ? 'Already recorded.' : 'Recorded.') }] };
  });
  mcp.transportFactory = () => new StdioServerTransport();
  return mcp;
}
