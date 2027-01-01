// A review turn's transcript lives in a dpi session on some device. WIPS knows the dpi session id
// and the agent; the hub's network tree knows which device holds that session.
import type { WireEntry } from "@sdk/api";
import { hub, deviceClient } from "../client/hub";
import { conversationRoute } from "./links";

/** The conversation that ran a review's turns: the device, the dpi session, the root agent. */
export interface ConversationTarget {
  deviceId: string;
  sessionId: string;
  agentId: number;
}

/**
 * The session's root conversation, matched by id only. A session with the same name but another
 * id is a different session (recreated after a backend reset): it does not hold these turns, so
 * linking it would show the wrong transcript.
 */
export async function transcriptTarget(
  dpiSessionId: string,
): Promise<ConversationTarget | undefined> {
  const { devices } = await hub.network();
  for (const device of devices) {
    const session = device.tree?.sessions.find((s) => s.id === dpiSessionId);
    if (!session) continue;
    // WIPS starts the job in agent `main`: the session's root conversation.
    const root = session.agents.find((a) => a.kind === "root") ?? session.agents[0];
    return root ? { deviceId: device.id, sessionId: session.id, agentId: root.id } : undefined;
  }
  return undefined;
}

/** The hub route of the session's root conversation. */
export async function transcriptRoute(dpiSessionId: string): Promise<string | undefined> {
  const target = await transcriptTarget(dpiSessionId);
  return target ? conversationRoute(target.deviceId, target.sessionId, target.agentId) : undefined;
}

/** Every stored entry of the conversation, all contexts included, oldest first. */
export async function conversationEntries(target: ConversationTarget): Promise<WireEntry[]> {
  const agent = deviceClient(target.deviceId).agent(target.sessionId, target.agentId);
  const entries: WireEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await agent.entries({ scope: "all", cursor, limit: 2000 });
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor);
  // The device scans entries newest first; the transcript reads them in order.
  return entries.sort((a, b) => a.id - b.id);
}
