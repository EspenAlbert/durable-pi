# Durable Pi Playground: hub + web client

The web interface of the Durable Agent Network. It runs no agents. The **hub** (Node, Express) keeps the device registry and tokens, proxies REST calls to each device's [`dpi-backend`](../dpi-backend), and multiplexes every device, session and agent stream into one SSE connection per browser tab. The **FE** (Vue 3, Vite 8) renders those streams through the SDK models in [`../dpi-sdk`](../dpi-sdk).

See the [repository README](../../README.md) for screenshots, the network setup and the demo.

The FE also holds the **review pages** for WIPS peer reviews: a queue, a review page per session, a list of your own open PRs, and an eval-case labeling page. They are clients of the WIPS review API, reached through the hub's `/api/wips` proxy, so a review links to its agent transcript on the same origin.

## Run

```bash
just install                         # once, from the repo root: the hub loads apps/dpi-sdk and the tests use apps/dpi-backend
just hub build                       # from the repo root: type-check and build the web UI the hub serves (again after FE changes)
just hub start                       # from the repo root: http://localhost:4781 (stops whatever already holds the port)
# or, from this directory after just install:
npm run build && npm start
npm run dev                          # Vite middleware with hot reload (no build needed)
```

| Option | Default | Meaning |
|---|---|---|
| `--port` / `DPI_HUB_PORT` | `4781` | hub port |
| `--host` / `DPI_HUB_HOST` | `127.0.0.1` | bind address. Anything else lets the network drive every device the hub holds tokens for |
| `DPI_HOME` | `~/.dpi` | where `network.sqlite` lives |
| `DPI_NETWORK_FILE` | `dpi-network.yaml`, found by walking up from the app | devices seeded into the registry at boot |
| `DPI_HUB_WIPS_URL` | `http://127.0.0.1:4790` | the WIPS server the review pages call through `/api/wips` |

## Routes

Every view has a URL; the hub serves `index.html` for any path, so each one loads directly.

| Path | View |
|---|---|
| `/` | the network tree, inspector and agent view |
| `/devices/:device/sessions/:session/conversations/:conversation` | the same, with that conversation (agent) selected; selecting another agent updates the URL |
| `/peer-review` | the review queue: sessions with open findings (the count is in the tab title), the polled review requests with `Assess` and `Start review`, a field to start a review of any PR, and every review. Each row with a review (in the queue, the requests and the list of all reviews) has `Delete` (archives its durable-pi session and removes the review and its workspace, so a new start clones again and begins at turn 1) |
| `/peer-review/:session` | one review: links that open the review agent's conversation here and its workspace (the PR clone, `review/`, `out/`) in Zed through `zed://file/…`, the PR summary and assessments, a card per finding with its message rendered as markdown and post / edit and post / reject / severity, a missed-finding form, the finish panel (verdict, note, next turn or now), the earlier threads on a follow-up, and links to the turns' transcripts |
| `/eval/cases?repo=&lens=&unlabeled=1` | eval-case labeling: keep and severity per case, saved on every click |

The review page's keys: `j`/`k` move, `p` post, `e` edit (or double-click the message; `Enter` posts, `Esc` keeps the draft and shows it rendered), `r` then `1`/`2`/`3` reject, `s` then `1`/`2`/`3` severity, `m` missed finding, `v` finish. The labeling page's: `j`/`k`, `y`/`n` keep, `1`/`2`/`3` severity, `a` accept.

## Hub API

| Route | Purpose |
|---|---|
| `GET /api/network` | devices with live status, device info and the last known tree (never tokens), plus `configFile`, the loaded `dpi-network.yaml` |
| `POST /api/devices/:id/check` | probe a device now. There are no device write routes: devices come from `dpi-network.yaml` and `just net register` |
| `GET`/`PUT /api/ui-state/:key` | selection, panel layout and tree width |
| `GET /api/stream` | the tab's SSE connection. The first frame carries its `streamId` |
| `PUT /api/stream/:streamId {subs}` | `<dev>/device?docs=…`, `<dev>/session/<sid>`, `<dev>/agent/<sid>/<aid>?docs=…`. Up to 20 keys. `network` is always on |
| `ALL /api/devices/:id/v1/*` | REST proxy with the device token injected. Answers 503 while the device is not online and 502 when it does not answer. Paths ending in `/events` answer 400: streams go through `/api/stream` |
| `ALL /api/wips/*` | proxy to WIPS (`DPI_HUB_WIPS_URL`) for the review pages. WIPS errors pass through; a WIPS that does not answer is a 502 `offline` |

`guard.ts` rejects unknown Host headers (DNS rebinding), cross-origin requests and non-JSON writes.

## Layout

```text
apps/dpi-playground-hub/src/   main (routes, options), monitor (status machine per device), proxy, wips (the WIPS proxy), mux, guard, seed
apps/dpi-playground-fe/src/
  Root.vue, router.ts           the router root (every view, plus the toast) and the routes
  App.vue                       top bar; network tree | inspector | agent view; help and path dialogs
  client/                       stream.ts (one EventSource, named slots), hub.ts, composables.ts, store.ts,
                                commands.ts (slash commands), jobs.ts (durable job runs),
                                signature.ts (tool parameters as a TypeScript declaration), markdown.ts, ids.ts
  components/                   NetworkSidebar + TreeRow + DeviceIcon, OfflinePanel,
                                Inspector tabs: Session (ContextBar), State (StateEditor), Tasks (TasksPanel),
                                  Tools, Extend (ExtensionsPanel),
                                AgentView + TranscriptItem + JobCard + Composer,
                                NewSessionDialog + DirBrowser, PromptDialog, ModelPicker,
                                NeedsMe (the open reviews, mine or others'), PageNav (the top bar's
                                page links), WipsShell (the review pages' frame)
  views/                        ReviewQueue, ReviewPage, MyPrs, EvalCases
  wips/                         api.ts (one function per WIPS route), generated/ (`just wips-page-client`
                                in the py-src workspace; do not edit), keys.ts, links.ts, queue.ts,
                                reviewActions.ts,
                                transcript.ts, format.ts, review.css
  style.css, network.css, jobs.css, extensions.css
tests/                          hub.test.ts, network-ui.mjs, device-ui.mjs, agent-features.mjs,
                                browser-close.mjs, e2e-network.mjs
```

## Tests

```bash
npm run build && npm run lint && npm test     # types, Vite build, Oxlint, hub test (faux devices)
node tests/network-ui.mjs                     # 28 browser checks against two faux devices (after npm run build)
DPI_DEVICE=<id> node tests/device-ui.mjs       # the web UI on one real device: turns, tools, model, App State, jobs, read only, fork, /compact, /reset
DPI_DEVICE=<id> node tests/agent-features.mjs  # steer, dedupe, withdraw, reject, read only, subagent, job, compact, reset
DPI_DEVICE=<id> node tests/browser-close.mjs   # quit Chrome mid-tool; the device finishes; a new browser reattaches
DPI_DEVICE=<id> node tests/e2e-network.mjs     # TUI + web + restart mid-tool + fork + reattach (needs a device that runs as a service)
```

The device suites need the hub running (`DPI_URL`, default `http://localhost:4781`). `DPI_DEVICE` defaults to `local`, except in `e2e-network.mjs`, which requires it and also drives the TUI in tmux. The browser suites use the installed Google Chrome; `HEADED=1` shows the window. Run them one device at a time, because they share the hub's persisted selection.

From the repo root, `just hub check` runs the first line, and `just test ui`, `just test device <id>` (device-ui, agent-features and browser-close), `just test devices` and `just test e2e <id>` run the rest. Build the web UI (`just hub build`) before the browser suites.
