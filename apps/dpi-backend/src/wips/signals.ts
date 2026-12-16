// The signal kinds this host can deliver to a task. A kind is defined once, here, so the route that
// delivers it and the task that waits for it agree on the name, the version and the shape of the value.
import { defineSignal, SubmissionSettled, type SignalToken } from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";

/**
 * WIPS woke the workflow for a turn it reserved. The signal key carries the turn number, `turn-N`,
 * so a retry of the same wake is a duplicate and a wake for the next turn waits for its own key.
 */
export const Wake = defineSignal({
  name: "wips.wake",
  version: 1,
  schema: obj({ reason: str(), eventRefs: arr(str()) }),
});

/**
 * The signal kinds the host delivers, by name. `pi.submission-settled` is pi-durable's built-in
 * signal: a submission with `notify` delivers it to that task when the submission settles.
 */
export const SIGNALS: Readonly<Record<string, SignalToken<unknown>>> = {
  [Wake.name]: Wake,
  [SubmissionSettled.name]: SubmissionSettled,
};

/** The signal kind a route asked for, or undefined when the host does not know it. */
export function signalToken(kind: string): SignalToken<unknown> | undefined {
  return SIGNALS[kind];
}

/** The signal kinds the host knows, for an error message. */
export const SIGNAL_KINDS = Object.keys(SIGNALS);
