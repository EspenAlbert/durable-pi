// The contract between the WIPS job and WIPS: the two routes the job calls, relative to its `wipsUrl`.
//
// The types come from `generated/wips-job-api.ts`, which `just wips-client` (py-src root) generates
// from the WIPS FastAPI spec. Do not write these shapes by hand: change the Python models
// (`code/py-play/wips/wips/models.py`) and regenerate. `just wips-client-check` fails when the
// generated files are stale or this file no longer type-checks against them.
import createClient from "openapi-fetch";
import type { components, paths } from "./generated/wips-job-api.js";

type Schemas = components["schemas"];

/** The plan WIPS returns for a turn. */
export type TurnPlan = Schemas["TurnPlan"];
/** The outcome the job posts after a turn. */
export type TurnReport = Schemas["TurnReport"];
/** WIPS's answer to a report. */
export type ReportAck = Schemas["ReportAck"];
/** A `prek run` result as the report carries it. */
export type HooksResult = Schemas["HooksResult"];
/** The PR clone part of a plan: clone dir, `kit_version`, setup trigger, and checks. */
export type RepoPlan = Schemas["RepoPlan"];
/** One repo check to run unless a green scope hash matches. */
export type PlannedCheck = Schemas["PlannedCheck"];
/** When and how the job re-runs the dependency install. */
export type PlannedSetup = Schemas["PlannedSetup"];
/** The PR clone part of a report: HEAD, setup and check results, resolved binary versions. */
export type RepoResult = Schemas["RepoResult"];
/** The dependency install's result, with how many attempts it took. */
export type SetupResult = Schemas["SetupResult"];
/** One `mise run` by the job. The spec only has its subclasses, so it is derived here. */
export type CommandResult = Omit<SetupResult, "attempts">;
/** A check's result with its scope hash. */
export type CheckResult = Schemas["CheckResult"];
/** One resolved binary from `mise ls --current --json`. */
export type BinaryVersion = Schemas["BinaryVersion"];

/** The WIPS routes the job calls: a turn plan in, a report out. */
export class WipsClient {
  private readonly client;

  constructor(
    readonly base: string,
    readonly session: string,
  ) {
    // openapi-fetch joins `baseUrl` and the path, so a trailing slash would double up.
    this.client = createClient<paths>({ baseUrl: base.replace(/\/+$/, "") });
  }

  /** The plan for a turn: what to do, the prompt to run, and the files to write. */
  async plan(turn: number): Promise<TurnPlan> {
    const { data, error, response } = await this.client.GET("/sessions/{session_id}/turns/{turn}", {
      params: { path: { session_id: this.session, turn } },
    });
    if (!data) throw Error(`WIPS turn plan ${turn}: ${response.status} ${JSON.stringify(error)}`);
    return data;
  }

  /** The outcome of a turn. */
  async report(turn: number, report: TurnReport): Promise<ReportAck> {
    const { data, error, response } = await this.client.POST("/sessions/{session_id}/turns/{turn}/report", {
      params: { path: { session_id: this.session, turn } },
      body: report,
    });
    if (!data) throw Error(`WIPS report ${turn}: ${response.status} ${JSON.stringify(error)}`);
    return data;
  }
}
