import { sameOccurrence } from '../state/decision/reducer';
import type { DecisionPresentation, RetiredDecisionAnswer } from '../state/decision/types';

type Question = Pick<DecisionPresentation, 'qid' | 'questionGeneration' | 'target'>;

interface AttemptLifecycle {
  track(controller: AbortController, signal: AbortSignal, work: Promise<void>): (changed: boolean) => void;
  defer(id: string): void;
  begin(id: string): (recheck: boolean) => void;
  onError(id: string, error: unknown): void;
}

export function createDeletedAnswerAttempts(lifecycle: AttemptLifecycle) {
  const active = new Map<string, {
    controller: AbortController;
    question: Question | null;
    seenAgain: boolean;
  }>();
  const waiting = new Map<string, Question>();
  let stopped = false;

  function blocked(id: string, question = waiting.get(id)): boolean {
    if (active.has(id)) return true;
    if (question === undefined) return false;
    for (const attempt of active.values()) {
      if (attempt.question && sameOccurrence(attempt.question, question)) return true;
    }
    for (const [earlier, queuedQuestion] of waiting) {
      if (sameOccurrence(queuedQuestion, question)) return earlier !== id;
    }
    return false;
  }

  return {
    blocked,
    inFlight(id: string) { return active.has(id); },
    skipInFlight(id: string): boolean {
      const attempt = active.get(id);
      if (!attempt) return false;
      attempt.seenAgain = true;
      return true;
    },
    start(answer: RetiredDecisionAnswer, signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<boolean>) {
      const { click, presentation } = answer;
      const id = click.interactionId;
      const question = presentation;
      if (stopped || signal?.aborted || active.has(id)) return;
      if (question && blocked(id, question)) {
        waiting.set(id, question);
        lifecycle.defer(id);
        return;
      }
      waiting.delete(id);
      const controller = new AbortController();
      const attemptSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const attempt = { controller, question, seenAgain: false };
      active.set(id, attempt);
      const finishRetry = lifecycle.begin(id);
      const work = Promise.resolve().then(async () => {
        let changed = false;
        try {
          changed = await run(attemptSignal);
        } catch (error) {
          if (!attemptSignal.aborted) lifecycle.onError(id, error);
        } finally {
          active.delete(id);
          finishRetry(!stopped && attemptSignal.aborted && attempt.seenAgain);
          finishTracking(changed);
        }
      });
      const finishTracking = lifecycle.track(controller, attemptSignal, work);
      work.catch(() => {});
    },
    retain(ids: Set<string>) {
      for (const id of waiting.keys()) if (!ids.has(id)) waiting.delete(id);
    },
    abort() {
      stopped = true;
      waiting.clear();
      for (const { controller } of active.values()) controller.abort();
    }
  };
}
