// Puts an agent's question to whoever is watching its run, and waits for the
// answer.
//
// The question is asked deep inside a tool call, which knows nothing about the
// request that started the run. AsyncLocalStorage supplies the link: a run
// installs its channel, and the tool call reads whatever is current.
//
// Nobody may be listening. A scheduled run has no UI, and a browser can close
// mid-question. Both must resolve, or the agent blocks forever.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/** What the model wants to know, as handed to the UI. */
export interface ElicitationRequest {
  id: string;
  /** The question, already phrased for a person. */
  message: string;
  /** JSON Schema of the expected answer — the UI builds its form from this. */
  requestedSchema: Record<string, unknown>;
}

/** The user's verdict. */
export type ElicitationAnswer =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

/** How a run reaches its user. Returning nothing means nobody answered. */
export interface ElicitationChannel {
  ask(request: ElicitationRequest): void;
}

/** How long a question may sit unanswered. */
const ANSWER_TIMEOUT_MS = 3 * 60 * 1000;

const channels = new AsyncLocalStorage<ElicitationChannel>();

/** In-flight questions, keyed by the id sent to the UI. */
const pending = new Map<string, (answer: ElicitationAnswer) => void>();

/**
 * Run `fn` with a channel {@link elicit} can reach.
 *
 * Anything the run awaits inherits the store, including the tool call deep
 * inside the agent loop that triggers the question.
 */
export function withElicitationChannel<T>(channel: ElicitationChannel, fn: () => Promise<T>): Promise<T> {
  return channels.run(channel, fn);
}

/** Ask the user, and wait. Throws when nobody is watching the run. */
export async function elicit(
  message: string,
  requestedSchema: Record<string, unknown>
): Promise<ElicitationAnswer> {
  const channel = channels.getStore();
  if (!channel) {
    throw new Error(
      "Nobody is watching this run, so the question can't be answered. " +
        "Don't ask again; if you can't continue without the answer, stop and report what you needed."
    );
  }

  const id = randomUUID();

  return new Promise<ElicitationAnswer>((resolve) => {
    const settle = (answer: ElicitationAnswer) => {
      if (!pending.delete(id)) return
      clearTimeout(timer);
      resolve(answer);
    };

    const timer = setTimeout(() => settle({ action: "cancel" }), ANSWER_TIMEOUT_MS);
    // Unref so a question in flight can't hold the process open on shutdown.
    timer.unref?.();

    pending.set(id, settle);

    try {
      channel.ask({ id, message, requestedSchema });
    } catch (error) {
      // The stream is gone — the user will never see this.
      console.warn(`Could not deliver elicitation ${id}:`, error);
      settle({ action: "cancel" });
    }
  });
}

/** Answer a pending question. False when it already timed out or was answered. */
export function resolveElicitation(id: string, answer: ElicitationAnswer): boolean {
  const settle = pending.get(id);
  if (!settle) return false;
  settle(answer);
  return true;
}

/**
 * Cancel every question a stream was waiting on.
 *
 * Called when the connection drops: without it the agent sits until the
 * timeout for an answer that can no longer arrive.
 */
export function cancelElicitations(ids: Iterable<string>): void {
  for (const id of ids) pending.get(id)?.({ action: "cancel" });
}
