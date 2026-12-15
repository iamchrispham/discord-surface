export const ANSWER_NOTICE_OUTCOMES = {
  POSTED: 'posted',
  UNKNOWN: 'unknown',
  SKIPPED: 'skipped',
  NOT_SENT: 'not_sent'
} as const;

type Outcome = typeof ANSWER_NOTICE_OUTCOMES[keyof typeof ANSWER_NOTICE_OUTCOMES];

export type AnswerNoticeOutcome =
  { kind: Exclude<Outcome, typeof ANSWER_NOTICE_OUTCOMES.NOT_SENT> } |
  { kind: typeof ANSWER_NOTICE_OUTCOMES.NOT_SENT; retryAt?: number };
