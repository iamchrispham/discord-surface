import { acknowledgmentCommand } from '../src/acknowledgment';
import {
  ClaudeProvider,
  CodexProvider,
  codexPrompt,
  dispatchAndObserve,
  finalText,
  messageRequest,
  type DispatchOutcome,
  type NativeMessage,
  type NativeProvider,
  type NativeState
} from '../src/native';

const message: NativeMessage = {
  id: 'discord-message-1',
  channelId: 'channel-1',
  guildId: 'guild-1',
  provider: 'codex',
  nativeId: '9caa5d21-2169-429d-918b-5f08651b5dbd',
  generation: 1,
  workspace: '/tmp/workspace',
  sessionRoot: '/tmp/sessions',
  endpoint: null,
  content: 'Inspect the reported failure.',
  state: 'accepted',
  replyText: null,
  observerCursor: null
};

const state: NativeState = {
  getMessage: () => message,
  claimDispatch: () => ({ claimed: true, message }),
  markSubmitted: () => message,
  markNotSubmitted: () => message,
  markDispatchFailed: () => message,
  markUncertain: () => message,
  markObservationUnavailable: () => message,
  recordNativeReply: () => ({ duplicate: false, message }),
  setObserverCursor: () => message,
  currentMessageBinding: () => ({ current: true, binding: { sessionRoot: message.sessionRoot } })
};

const submitted: DispatchOutcome = { status: 'submitted', cursor: null };
const acknowledgmentFor = (nativeMessage: NativeMessage) => acknowledgmentCommand(nativeMessage, '/tmp/unused-contract-probe.sqlite');
const provider: NativeProvider = new CodexProvider({ acknowledgmentFor });
const claudeProvider: NativeProvider = new ClaudeProvider({ waitForReply: async () => ({ stopped: true }) });

if (submitted.status === 'submitted') {
  const cursor = submitted.cursor;
  void cursor;
}

const request: string = messageRequest(message);
const prompt: string = codexPrompt(message, acknowledgmentFor(message));
const final: string | null = finalText({ type: 'response_item', payload: null }, '[[discord-surface:discord-message-1]]');
void request;
void prompt;
void final;
void claudeProvider;

void dispatchAndObserve(state, message.id, { codex: provider }).then(report => {
  const status: string = report.status;
  void status;
});

// @ts-expect-error Message states are a finite domain.
const invalidState: NativeMessage = { ...message, state: 'typo' };
void invalidState;
