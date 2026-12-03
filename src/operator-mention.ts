const OPERATOR_ID = /^\d{17,20}$/;

export class OperatorMentionError extends Error {
  constructor() {
    super('notifying the operator requires a configured operator id of 17 to 20 digits');
    this.name = 'OperatorMentionError';
  }
}

export interface AllowedMentions {
  parse: string[];
  users?: string[];
}

export interface OperatorMention {
  text: string;
  allowedMentions: AllowedMentions;
}

export function isOperatorId(value: unknown): value is string {
  return typeof value === 'string' && OPERATOR_ID.test(value);
}

// parse stays empty so text written by a session can never ping @everyone, a role or another user.
export function operatorMention(operatorId: unknown): OperatorMention {
  if (!isOperatorId(operatorId)) throw new OperatorMentionError();
  return { text: `<@${operatorId}>`, allowedMentions: { parse: [], users: [operatorId] } };
}

export const WIDEST_OPERATOR_MENTION = operatorMention('9'.repeat(20));

export function withOperatorMention(mention: OperatorMention, text: string): string {
  return `${mention.text} ${text}`;
}
