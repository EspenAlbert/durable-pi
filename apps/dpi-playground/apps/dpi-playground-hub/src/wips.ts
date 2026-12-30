// WIPS proxy: /api/wips/... → <DPI_HUB_WIPS_URL>/... so the review pages and the agent transcripts
// share the hub's origin. WIPS has no token; the hub's guard still applies in front of it.
import type { RequestHandler } from "express";

const err = (code: string, message: string) => ({ error: { code, message } });

export function wipsProxy(baseUrl: string): RequestHandler {
  const base = baseUrl.replace(/\/+$/, "");
  return async (req, res) => {
    const path = req.originalUrl.replace(/^\/api\/wips/, "") || "/";
    const hasBody = !["GET", "HEAD", "DELETE"].includes(req.method);
    const closed = new AbortController();
    res.on("close", () => closed.abort());
    try {
      const upstream = await fetch(base + path, {
        method: req.method,
        headers: hasBody ? { "content-type": "application/json" } : {},
        body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
        // An assess clones and may build the provider schema: minutes, not seconds.
        signal: AbortSignal.any([closed.signal, AbortSignal.timeout(900_000)]),
      });
      const text = await upstream.text();
      res
        .status(upstream.status)
        .type(upstream.headers.get("content-type") ?? "application/json")
        .send(text);
    } catch (e) {
      if (closed.signal.aborted) return;
      res
        .status(502)
        .json(err("offline", `WIPS did not answer at ${base}: ${(e as Error).message}`));
    }
  };
}
