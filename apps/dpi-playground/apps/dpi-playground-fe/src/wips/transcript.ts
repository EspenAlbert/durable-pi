// A review turn's transcript lives in a dpi session on some device. WIPS knows the dpi session id
// and the agent name; the hub's network tree knows which device holds that session.
import { hub } from "../client/hub";
import { conversationRoute } from "./links";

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
