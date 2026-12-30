// A review turn's transcript lives in a dpi session on some device. WIPS knows the dpi session id
// and the agent; the hub's network tree knows which device holds that session.
import { hub } from "../client/hub";
import { conversationRoute } from "./links";

/**
 * The hub route of the session's root conversation, matched by id only. A session with the same
 * name but another id is a different session (recreated after a backend reset): it does not hold
 * these turns, so linking it would show the wrong transcript.
 */
export async function transcriptRoute(dpiSessionId: string): Promise<string | undefined> {
  const { devices } = await hub.network();
  for (const device of devices) {
    const session = device.tree?.sessions.find((s) => s.id === dpiSessionId);
    if (!session) continue;
    // WIPS starts the job in agent `main`: the session's root conversation.
    const root = session.agents.find((a) => a.kind === "root") ?? session.agents[0];
    return root ? conversationRoute(device.id, session.id, root.id) : undefined;
  }
  return undefined;
}
