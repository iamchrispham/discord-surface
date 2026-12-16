import { sameOccurrence } from '../state/decision/reducer';
import type { DecisionAnswerAttempt, DecisionClick, DecisionPresentation } from '../state/decision/types';

type Question = Pick<DecisionPresentation, 'qid' | 'questionGeneration' | 'target'>;

interface AttemptLifecycle {
  track(controller: AbortController, signal: AbortSignal, work: Promise<unknown>): (changed: boolean) => void;
  defer(id: string): void;
  begin(id: string): (recheck: boolean) => void;
  onError(click: DecisionClick, error: unknown): void;
}

export function createDeletedAnswerAttempts(lifecycle: AttemptLifecycle) {
  const active = new Map<string, {
    controller: AbortController;
    question: Question | null;
    seenAgain: boolean;
    work: Promise<unknown>;
  }>();
  const waiting = new Map<string, Question>();
  let stopped = false;

  function sameQuestion(left: Question | null, right: Question | null): boolean {
    return !!left && !!right && sameOccurrence(left, right);
  }

  function blocked(id: string, question = waiting.get(id)): boolean {
    if (active.has(id)) return true;
    if (question === undefined) return false;
    for (const attempt of active.values()) {
      if (sameQuestion(attempt.question, question)) return true;
    }
    for (const [earlier, queuedQuestion] of waiting) {
      if (sameOccurrence(queuedQuestion, question)) return earlier !== id;
    }
    return false;
  }

  function launch<T>(answer: DecisionAnswerAttempt, signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>, changed: (result: T) => boolean): Promise<T> {
    const id = answer.click.interactionId;
    const controller = new AbortController();
    const attemptSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const attempt = { controller, question: answer.presentation, seenAgain: false, work: Promise.resolve() as Promise<unknown> };
    active.set(id, attempt);
    const finishRetry = lifecycle.begin(id);
    let didChange = false;
    const work = Promise.resolve().then(async () => {
      try {
        const result = await run(attemptSignal);
        didChange = changed(result);
        return result;
      } finally {
        active.delete(id);
        finishRetry(!stopped && attemptSignal.aborted && attempt.seenAgain);
        finishTracking(didChange);
      }
    });
    attempt.work = work;
    const finishTracking = lifecycle.track(controller, attemptSignal, work);
    return work;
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
    async run<T>(answer: DecisionAnswerAttempt, signal: AbortSignal | undefined,
      work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
      while (!stopped && !signal?.aborted) {
        const previous = active.get(answer.click.interactionId) ??
          [...active.values()].find(attempt => sameQuestion(attempt.question, answer.presentation));
        if (!previous) return launch(answer, signal, work, () => false);
        await Promise.allSettled([previous.work]);
      }
    },
    start(answer: DecisionAnswerAttempt, signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<boolean>) {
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
      launch(answer, signal, async attemptSignal => {
        try {
          return await run(attemptSignal);
        } catch (error) {
          if (!attemptSignal.aborted) lifecycle.onError(click, error);
          return false;
        }
      }, changed => changed).catch(() => {});
    },
    retain(ids: Set<string>) {
      for (const id of waiting.keys()) if (!ids.has(id)) waiting.delete(id);
    },
    forget(id: string) { waiting.delete(id); },
    abort() {
      stopped = true;
      waiting.clear();
      for (const { controller } of active.values()) controller.abort();
    }
  };
}
