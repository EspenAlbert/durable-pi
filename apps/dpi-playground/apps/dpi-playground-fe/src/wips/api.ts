// One function per WIPS route the review pages call, typed against the generated `paths`
// (`just wips-page-client`). A renamed path, a changed body, or a dropped response field fails
// `vue-tsc`, so `just wips-page-client-check` catches a WIPS route change in py-play.
import type { components, paths } from "./generated/wips-page-api";

export type Schemas = components["schemas"];
export type QueueItem = Schemas["QueueItem"];
export type ReviewSummary = Schemas["ReviewSummary"];
export type ReviewRequest = Schemas["ReviewRequestView"];
export type MyPr = Schemas["MyPrView"];
export type RequestAssessment = Schemas["RequestAssessment"];
export type SessionReview = Schemas["SessionReview"];
export type FindingView = Schemas["FindingView"];
export type Severity = FindingView["severity"];
export type RejectReason = Schemas["RejectReason"];
export type Verdict = Schemas["Verdict"];
export type SubmitMode = Schemas["SubmitMode"];
export type EvalCase = Schemas["EvalCase"];
export type CaseLabel = Schemas["CaseLabel"];
export type LabelBody = Schemas["LabelBody"];

export const SEVERITIES = ["high", "medium", "low"] as const satisfies readonly Severity[];
export const REJECT_REASONS = [
  "code_is_fine",
  "not_worth_it",
  "does_not_apply",
] as const satisfies readonly RejectReason[];

type Method = "get" | "post" | "put" | "delete";
type Operation<P extends keyof paths, M extends Method> = NonNullable<paths[P][M]>;
type Json<R> = R extends { content: { "application/json": infer T } } ? T : never;
type Ok<O> = O extends { responses: infer R }
  ? R extends { 200: infer A }
    ? Json<A>
    : R extends { 202: infer A }
      ? Json<A>
      : never
  : never;
type Body<O> = O extends { requestBody: { content: { "application/json": infer B } } }
  ? B
  : O extends { requestBody?: { content: { "application/json": infer B } } }
    ? B
    : never;
type Query<O> = O extends { parameters: { query?: infer Q } } ? NonNullable<Q> : never;

/** A failed WIPS call: the status and the message from whichever error shape answered. */
export class WipsError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** WIPS answers `{error: "…"}`, FastAPI `{detail: …}`, the hub proxy `{error: {message}}`. */
function errorMessage(data: unknown, fallback: string): string {
  const d = data as { error?: unknown; detail?: unknown } | undefined;
  if (typeof d?.error === "string") return d.error;
  const nested = (d?.error as { message?: string } | undefined)?.message;
  if (nested) return nested;
  if (typeof d?.detail === "string") return d.detail;
  if (Array.isArray(d?.detail))
    return d.detail
      .map((x: { loc?: unknown[]; msg?: string }) => `${(x.loc ?? []).join(".")}: ${x.msg}`)
      .join("; ");
  return fallback;
}

async function call<P extends keyof paths, M extends Method>(
  method: M,
  path: P,
  options: {
    params?: Record<string, string | number>;
    query?: Query<Operation<P, M>>;
    body?: Body<Operation<P, M>>;
  } = {},
): Promise<Ok<Operation<P, M>>> {
  let url = String(path).replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = options.params?.[name];
    if (value === undefined) throw Error(`${String(path)} needs ${name}`);
    return encodeURIComponent(String(value));
  });
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(options.query ?? {}))
    if (value !== undefined && value !== null) query.set(key, String(value));
  if (query.size) url += `?${query}`;
  const hasBody = method !== "get" && method !== "delete";
  const r = await fetch(`/api/wips${url}`, {
    method: method.toUpperCase(),
    headers: hasBody ? { "content-type": "application/json" } : {},
    body: hasBody ? JSON.stringify(options.body ?? {}) : undefined,
  });
  const data = await r.json().catch(() => undefined);
  if (!r.ok) throw new WipsError(errorMessage(data, `${r.status} ${r.statusText}`), r.status);
  return data as Ok<Operation<P, M>>;
}

export const wips = {
  queue: () => call("get", "/peer-review/queue"),
  requests: () => call("get", "/peer-review/requests"),
  refreshRequests: (force: boolean) =>
    call("post", "/peer-review/requests/refresh", { body: { force } }),
  myPrs: () => call("get", "/peer-review/mine"),
  assess: (repo: string, number: number) => {
    const [owner, name] = repo.split("/", 2);
    return call("post", "/peer-review/requests/{owner}/{name}/{number}/assess", {
      params: { owner, name, number },
    });
  },
  start: (pr: string) => call("post", "/peer-review/start", { body: { pr } }),
  reviews: () => call("get", "/peer-review/reviews"),
  deleteReview: (session: string) =>
    call("delete", "/peer-review/{session}", { params: { session } }),
  session: (session: string) => call("get", "/peer-review/{session}", { params: { session } }),
  refreshThreads: (session: string) =>
    call("post", "/peer-review/{session}/threads/refresh", { params: { session } }),
  act: (session: string, findingId: string, body: Schemas["ActionBody"]) =>
    call("post", "/peer-review/{session}/findings/{finding_id}/actions", {
      params: { session, finding_id: findingId },
      body,
    }),
  addFinding: (session: string, body: Schemas["AddFindingBody"]) =>
    call("post", "/peer-review/{session}/findings", { params: { session }, body }),
  verdict: (session: string, body: Schemas["VerdictBody"]) =>
    call("post", "/peer-review/{session}/verdict", { params: { session }, body }),
  submit: (session: string, body: Schemas["SubmitBody"]) =>
    call("post", "/peer-review/{session}/submit", { params: { session }, body }),
  cases: (query: Query<Operation<"/eval/cases", "get">>) => call("get", "/eval/cases", { query }),
  label: (caseId: string, body: LabelBody) =>
    call("put", "/eval/cases/{case_id}/label", { params: { case_id: caseId }, body }),
  clearLabel: (caseId: string) =>
    call("delete", "/eval/cases/{case_id}/label", { params: { case_id: caseId } }),
};
