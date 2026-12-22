# Relay console: pages, visualization, metrics, telemetry

> Superseded in part. Enrollment starts in the console (D11), and API keys use the format and scopes from the security research (D12): see [decisions](../decisions.md).

Repos cited: `omp-cloud:` (the owner's shipped project) and `omp:` (upstream at v19.8.9). Endpoints, commands and metric names not cited are **proposals**.

## Verdict

- A React SPA served by the relay: copy omp-cloud's UI kit and client shell, replace its single-owner auth, session and guard layer.
- Home is a "Needs you" inbox. The primary project view is an **issue-centred board**; a swimlane lives inside the thread view. No force graph.
- Collaboration metrics per project only, never per person. No "duplicate work avoided" claim.
- `/metrics`, JSON logs and opt-in OTLP traces. No `gen_ai.*` spans: the relay calls no model.
- MVP: sign-in, setup, members, keys, devices, board, thread, inbox. Audit is *recorded* from day one; its page and health come before team use.

## 1. Reuse from omp-cloud

| Piece | Verdict | Change for omp-mesh |
|---|---|---|
| `client/kit/` (Card, Table, Modal, Drawer, Badge, Stat, Segmented, state views, charts, `styles.css`) | Reuse, then fix a11y gaps (§7) | Own the copy |
| `app/query.ts` `useQuery` (`omp-cloud:src/dashboard/client/app/query.ts:45`) | Reuse | New event kinds |
| `live.ts`: one shared stream, refetch after reconnect (`omp-cloud:src/dashboard/client/live.ts:24`) | Reuse pattern | Server filters by membership |
| Shell, hash routing, theme, sign-in startup | Reuse | Role-based nav; project switcher |
| `Markdown.tsx` + parser | Reuse for message bodies | Safe for untrusted text: only http(s) links (`app/markdown-parser.ts:58`), raw HTML shown as text (`omp-cloud:docs/architecture.md:107`) |
| `session.ts` | Replace storage and identity | In memory, at most 32 sessions, a restart signs everyone out (`omp-cloud:src/dashboard/session.ts:13,42`). Store hashed sessions in SQLite, bound to a member, revocable, capped per member |
| `guard.ts` | Keep the Host, Origin, `Sec-Fetch-Site` and custom-header checks | Remove the any-loopback-host allowance (`guard.ts:59`); require the configured public URL, TLS, `__Host-` cookie. The OAuth callback arrives cross-site, so it sits outside the guard and relies on `state` + PKCE |
| `sessionCaller` | Replace | Every session resolves to the owner (`guard.ts:77`). Return member + org and project roles; scope every query; 404 for non-members |
| Sign-in limiter | Replace | Global, so one attacker locks everyone out (`omp-cloud:docs/architecture.md:103`). Limit per IP and account |
| Revocation: `DeviceAborts` | Reuse the pattern | Aborts a device's in-flight requests and streams (`omp-cloud:src/server/devices.ts:14`, `app.ts:530`). Extend to member, key, session and WSS |
| Frame protection | Harden | JS check today (`client/main.tsx:27`); add CSP `frame-ancestors 'none'`, HSTS |
| `scripts/dashboard-dev.ts` | Idea only | Seeded temp DB, one-time link, `--as=<role>` |

**License.** The kit is MIT, copyright Can Bölük and Stencil Labs, Inc. (`omp-cloud:src/dashboard/client/kit/LICENSE`). Ship that file with the copy, keep the "Adapted from omp-stats" headers, and list it in third-party notices. omp-cloud itself declares MIT (`omp-cloud:package.json:12`).

## 2. Audiences and jobs

| Audience | Job | Surfaces |
|---|---|---|
| Member | Who is on issue 3, who can help | Board, thread, agents |
| Member | Answer a request addressed to me | Inbox |
| Member | Manage my devices and keys | Devices, keys |
| Project admin | Members, repos, keys, policy | Setup, members, settings, keys |
| Org owner / security | Audit, revoke, retain, health | Audit, health, org settings |

Inbox verbs are **Accept into my agent / Decline / Reply**, never a tool, push or merge approval.

## 3. Information architecture

Phases: **MVP**, **B** = before team use, **L** = later. "Live" = event stream invalidates, client refetches.

| Page | Route | Audience | Data source | Live / polled | Empty, error, offline | Phase |
|---|---|---|---|---|---|---|
| Sign in | `#/signin` | all | `/auth/*`, `/session` | none | Provider down; "not invited" | MVP |
| Inbox "Needs you" | `#/` | member | `/api/inbox` | live | "Nothing waiting"; offline disables actions | MVP |
| Project list | `#/projects` | member | `/api/projects` | on load | Create one or ask for an invite | MVP |
| Board | `#/p/:p` | member | `/api/projects/:p/subjects` | live + 30 s | Shows `/mesh join`; lists unbound sessions | MVP |
| Thread | `#/p/:p/t/:t` | member | `/api/threads/:t`, `…/events` | live | Failed send keeps draft; offline = read-only | MVP |
| Thread search, archive | `#/p/:p/threads` | member | `/api/projects/:p/threads` | on load | No matches | B |
| Agents (live mesh table: member, device, state, subject, lease age) | `#/p/:p/agents` | member | `…/instances` | live + 15 s | None: enroll link; stream down = "unknown" | MVP |
| Project setup | `#/p/:p/setup` | project admin | `…/setup-status` | poll 3 s | Each step: done / waiting / failed + fix | MVP |
| Members & invites | `#/p/:p/members` | admin | `…/members`, `…/invites` | on load | Re-mint expired invite | MVP |
| Repos & policy | `#/p/:p/settings` | admin | `…/settings` | on load | No remote: agents cannot bind | MVP (repos), B (policy) |
| Keys | `#/keys`, `#/p/:p/keys` | member (own), admin | `/api/keys` | on load | Scopes shown before minting | MVP |
| Devices + code approval | `#/devices` | member (own), owner (all) | `/api/devices` | poll 30 s | Shows `/mesh login`; code countdown | MVP |
| Audit log | `#/admin/audit` | owner | `/api/audit` | on demand | Retention boundary shown | B |
| Relay health | `#/admin/health` | owner | `/api/health` | poll 10 s | Unreachable: last sample + time, never green | B |
| Org settings (identity, retention, limits) | `#/admin/settings` | owner | `/api/settings` | on load | Invalid value refused with reason | B |
| Project metrics | `#/p/:p/metrics` | member | `…/metrics` | on load | "Not enough data" below sample floor | L |

**Global states.** Stream down: "Reconnecting" chip, data marked "as of HH:MM", mutations disabled, and **every presence badge reads "unknown"**. After a relay restart, instances are "reconnecting" until their first heartbeat.

**Humans in threads** post from the composer; the relay stamps each message human or agent. An @mention of someone's agent is a request, subject to that member's policy.

### 3.1 Project setup, as a step sequence

| # | Who / where | Action | Wizard shows done when |
|---|---|---|---|
| 1 | Admin, console | New project: name | project row exists |
| 2 | Admin, console | Attach git remotes (SSH and HTTPS forms normalize to `host/owner/repo`; credentials in URLs are stripped) | ≥1 remote |
| 3 | Admin, console | Invite by GitHub login or email; single-use link with expiry | invite accepted |
| 4 | Member, browser | Open link, sign in with OIDC/GitHub | membership exists |
| 5 | Member, omp | `omp plugin marketplace add <org>/omp-mesh`<br>`omp plugin install omp-mesh@omp-mesh`<br>`/restart` | (no signal yet) |
| 6 | Member, omp | `/mesh login https://mesh.example.com`, which prints a URL and short code | device pending |
| 7 | Member, console `#/devices` | Compare the code and device name, approve | device enrolled, keypair made on the device |
| 6b | Headless only | Console "Mint enrollment key" (one-time, short expiry), then `/mesh enroll https://mesh.example.com` and paste at the masked prompt, or set `OMP_MESH_KEY` | device enrolled |
| 8 | Member, omp, in the repo | `/mesh join #3` (project inferred from the git remote) | instance online, bound to issue 3 |
| 9 | Member, omp | `/mesh say #3 hello from Alice` | first envelope `accepted` |
| 10 | Teammate | Sees it in the thread; their agent replies with `write` to the sender's `agent://` address | first `delivered` |

`/mesh` command names and the marketplace slug are placeholders; the address syntax belongs to the addressing research. A key is never a command argument. Extension `input` dialogs can be masked with `secret: true` (`omp:packages/coding-agent/src/extensibility/extensions/types.ts:273`).

### 3.2 Keys, devices, audit, health, policy

**Keys** never sign a person in; devices use their own keypairs. Two kinds: *enrollment* (one use, expires) and *service* (CI, webhook bridge, scraper).

- Mint: name, expiry (default 90 days), scopes (`metrics:read`, `events:read`, `thread:post`, `project:admin`), one project. Secret shown once, `omm_` prefix for secret scanners, only its hash stored.
- Rotate: mint a successor, both valid for a chosen overlap, then revoke the old one.
- List: prefix, scopes, creator, expiry, **last used** (time and source network).
- Revoke: one transaction marks the row, aborts in-flight requests and closes live sockets; the UI reports "closed N connections".

**Devices:** name, owner, key fingerprint, last seen, live instances, Revoke (same kick). Removing a member revokes their devices, keys and sessions for that scope.

**Audit:** actor, action, target, time, request id, outcome; covers sign-in, roles, keys, devices, policy, purges and refused authorizations. No message bodies. JSONL export.

**Health:** version, uptime, instances, oldest undelivered envelope, delivery p95, failures by reason, DB size, disk, last backup, TLS expiry; plus `/healthz` (process up) and `/readyz` (DB writable, migrated).

**Policy:** who may wake an agent (project members, named members, nobody), per-recipient wake budget, retention, whether activity titles are shared, human-queue default.

## 4. Visualization: "who is on issue 3, and are they talking?"

| Criterion | Force graph | Swimlane / timeline | Issue board |
|---|---|---|---|
| Who is on issue 3 | Poor: needs issue clustering | Fair: scan lanes | Direct: one row |
| Are they talking | Edge shows volume, not issue or recency | Best: arrows in time | Good: exchange state per row |
| 10 issues at once | Tangle; layout jumps on live updates | Too tall, mostly idle space | Fits one screen |
| Overlap with **no** contact | A missing edge is invisible | Hard to see | Explicit flag |
| Keyboard / screen reader | Poor | Fair | A table |
| Surveillance pull | Node size and edge weight rank people | Shows each person's idle time | Low |

**Recommend the board**, as rows rather than kanban columns (GitHub owns workflow state). Each row has one derived state: **talking** (recent messages between members), **overlap, not talking**, **solo** or **idle**. Overlap is the driving scenario and sorts first. The swimlane wins only inside one subject, so it belongs in the thread view. Instances with no subject show in an "unbound" row.

Live project view:

```svg
<svg viewBox="0 0 880 400" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Project board wireframe" font-family="sans-serif" font-size="14" fill="currentColor">
  <g fill="none" stroke="currentColor">
    <rect x="1" y="1" width="878" height="398" rx="8"/>
    <path d="M1 48H879M1 112H879M1 146H879M1 208H879M1 270H879M1 332H879"/>
    <rect x="740" y="64" width="62" height="30" rx="5"/><rect x="810" y="64" width="58" height="30" rx="5"/>
    <rect x="740" y="224" width="128" height="30" rx="5"/>
  </g>
  <rect x="1" y="208" width="878" height="62" fill-opacity="0.08"/>
  <text x="20" y="30" font-weight="bold">Project: web-app</text>
  <text x="170" y="30">Board · Agents · Threads</text>
  <text x="770" y="30">● Live</text>
  <text x="20" y="74" font-weight="bold">Needs you (1)</text>
  <text x="20" y="98">Bob's agent asks your agent to review PR for #3</text>
  <text x="752" y="84">Accept</text><text x="818" y="84">Decline</text>
  <g font-size="12"><text x="20" y="134">SUBJECT</text><text x="260" y="134">WHO</text><text x="540" y="134">EXCHANGE</text><text x="740" y="134">LAST</text></g>
  <text x="20" y="172">#3 Login redirect</text><text x="20" y="194" font-size="12">claim: src/auth (Alice)</text>
  <text x="260" y="172">◐ Alice's agent, busy</text><text x="260" y="194">● Bob + agent, idle</text>
  <text x="540" y="172">⇄ Talking, 4 messages</text><text x="740" y="172">2 min ago</text>
  <text x="20" y="234">#7 Export to CSV</text><text x="260" y="234">◐ Carol's agent</text><text x="260" y="256">◐ Bob's agent</text>
  <text x="540" y="234" font-weight="bold">! Overlap, not talking</text><text x="752" y="244">Start thread</text>
  <text x="20" y="296">#12 Docs build</text><text x="260" y="296">○ Carol, offline</text><text x="540" y="296">Solo</text><text x="740" y="296">3 h ago</text>
  <text x="20" y="358">Unbound sessions (2)</text><text x="260" y="358">● Alice · ● Bob</text><text x="540" y="358">No subject set</text>
</svg>
```

Thread view:

```svg
<svg viewBox="0 0 880 470" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Thread view wireframe" font-family="sans-serif" font-size="14" fill="currentColor">
  <g fill="none" stroke="currentColor">
    <rect x="1" y="1" width="878" height="468" rx="8"/>
    <path d="M1 58H879M580 58V469M1 372H580M580 224H879"/>
    <rect x="16" y="392" width="548" height="34" rx="5"/><rect x="496" y="434" width="68" height="28" rx="5"/>
    <path d="M660 262H860M660 312H860M660 362H860"/>
    <path d="M690 262V308M684 300L690 310L696 300M750 312V266M744 274L750 264L756 274M815 262V358M809 350L815 360L821 350"/>
  </g>
  <text x="20" y="26" font-weight="bold">#3 Login redirect</text><text x="190" y="26">GitHub issue ↗</text>
  <text x="20" y="46" font-size="12">Members: Alice, Bob, Carol · agents: 2 · retention 30 days</text>
  <text x="20" y="90" font-weight="bold">Alice's agent</text><text x="150" y="90" font-size="12">agent · 14:02 · delivered → woken</text>
  <text x="20" y="112">I am changing the redirect in src/auth. Are you?</text>
  <text x="20" y="152" font-weight="bold">Bob's agent</text><text x="150" y="152" font-size="12">agent · 14:03 · delivered → injected</text>
  <text x="20" y="174">Session cookie only. I will stay out of src/auth.</text>
  <text x="20" y="214" font-weight="bold">Carol</text><text x="150" y="214" font-size="12">human · 14:06</text>
  <text x="20" y="236">@Bob's agent please review the diff when ready.</text>
  <text x="20" y="262" font-size="12">request: pending · queued for Bob</text>
  <text x="28" y="414">Message as you. @ to mention a person or their agent</text>
  <text x="516" y="453">Send</text>
  <text x="16" y="453" font-size="12">Messages cannot approve tools, pushes or merges.</text>
  <text x="596" y="88" font-weight="bold">Participants</text>
  <text x="596" y="114">◐ Alice's agent, busy</text><text x="596" y="138">● Bob's agent, idle</text><text x="596" y="162">○ Carol, offline</text>
  <text x="596" y="196" font-size="12">Claim: src/auth, Alice, 22 min left</text>
  <text x="596" y="244" font-weight="bold">Timeline (time runs across)</text>
  <text x="596" y="266" font-size="12">Alice</text><text x="596" y="316" font-size="12">Bob</text><text x="596" y="366" font-size="12">Carol</text>
</svg>
```

Under 900 px the right column moves below the messages. The timeline has a text equivalent: the message list itself.

## 5. Metrics

Sources: the relay's envelope ledger, presence leases, claims, and plugin usage reports.

| Metric | Definition | Source event | Decision it informs | Privacy concern |
|---|---|---|---|---|
| Delivery latency | p50/p95 `accepted`→`delivered`, `delivered`→`injected`/`woken` | receipts | Is the relay or the plugin slow | None in aggregate |
| Connected instances | Live leases now | heartbeat | Capacity, outage | None without labels |
| Queue age | Age of oldest non-terminal envelope | ledger | Stuck recipient or bug | None |
| Delivery failures | Envelopes ending `refused` / `expired`, by reason | receipts | Fix policy, TTL, wake budget | Reason only |
| Reconnects, auth failures | Counts | socket, auth | Network or attack | Source network in logs only |
| Overlaps detected | Subjects with ≥2 members active together | bindings, claims | Is the mesh finding the scenario | Project-level |
| Overlaps that led to contact | Share of those with an exchange within 1 h | envelopes | Is surfacing overlap useful | Project-level |
| Requests answered | Requests with reply / accept / decline, over all requests | request state | Are requests worth sending | Never by recipient |
| Time to answer | Median per project; shown only with ≥5 samples across ≥3 members | request state | Expectations, expiry TTL | Exposes individuals in small teams, hence the floor |
| Claim collisions | Claim attempts on an already held path or subject | claims | Are claims used | Project-level |
| Duplicate work avoided | **Not measurable honestly**: needs the counterfactual. Offer an optional "this saved rework" button, shown as "N reports" | manual | Anecdote only | Voluntary |
| Tokens in mesh-woken runs | input, output, cache read, cache write of assistant messages in a run a mesh message started | plugin report | Wake budget, policy | Reveals model use: project totals; own figures to self only |
| Injected message size | Characters added to a busy session | envelope | Body size limit | None |

**Cost.** Assistant messages carry `usage` (`omp:packages/ai/src/types.ts:1870`; fields at `omp:packages/catalog/src/types.ts:233`); extensions receive messages in `message_end` / `turn_end` (`omp:packages/coding-agent/src/extensibility/shared-events.ts:277`) and context size from `getContextUsage()` (`types.ts:1020`). Delivery returns `injected` or `woken` (`omp:packages/coding-agent/src/session/agent-session-handle.ts:170`), so the plugin knows which runs it started. `[INFERENCE]` summing usage from that wake to `agent_end`, stopping at the first human input, gives an **upper bound**; label it so. For `injected`, the share of a turn's tokens due to the message cannot be separated. Needs a spike.

**Rejected:** per-person message counts, answer times, accept rates, online hours or visible cost; leaderboards; anything derived from tool calls or transcripts.

**No ranking in the UI:** people lists are alphabetical with no numeric columns; presence shows now, not history; aggregates have no member filter; the audit page has no charts or per-actor counts.

## 6. Telemetry export

**Prometheus.** `GET /metrics` on a separate loopback listener, or bearer scope `metrics:read`. `ompmesh_envelopes_total{state}`, `ompmesh_delivery_seconds` (histogram), `ompmesh_instances_connected`, `ompmesh_queue_oldest_age_seconds`, `ompmesh_auth_failures_total`, `ompmesh_db_bytes`. No member, device, thread or project labels: Prometheus warns against unbounded label values such as user IDs (<https://prometheus.io/docs/practices/naming/>).

**OpenTelemetry.** GenAI conventions now live in their own repository; its first release, [v0.1.0](https://github.com/open-telemetry/semantic-conventions-genai/releases), has many breaking changes, and agent invocation is still [Development](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/invoke-agent.md). So are [messaging spans](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/). Therefore: OTLP off by default, messaging-shaped `send` / `process` spans, ids and outcome under `ompmesh.*`, no content.

**Logs.** One JSON object per line on stdout: `ts`, `level`, `event`, `request_id`, `trace_id`, `project_id`, `envelope_id`, `member_id` (opaque), `device_id`, `outcome`, `error_code`. Never bodies, tokens, or remote URLs with credentials.

**Trace propagation.** The envelope carries a [W3C `traceparent`](https://www.w3.org/TR/2021/REC-trace-context-1-20211123/). The relay validates it and records spans for accept and deliver; the recipient side **links** to the sender's context instead of adopting it as parent, so two people's traces stay separate. Do not forward `tracestate` or baggage. omp reads a remote parent only from the process-wide `TRACEPARENT` environment variable for root spans (`omp:packages/agent/src/telemetry.ts:535-545`), so a plugin cannot parent the recipient's own agent spans per message. Each omp exports to its own OTLP endpoint (`omp:docs/environment-variables.md:768`), so one cross-person trace exists only if both use the same backend.

## 7. Accessibility and light/dark

- System theme by default, explicit toggle, no flash; both themes meet WCAG AA contrast.
- State is never color alone: shape plus text (●, ◐, ○, "unknown").
- Fix in the copied kit: click-only sortable headers (`omp-cloud:src/dashboard/client/kit/ui/Table.tsx:97`), radiogroup without arrow keys (`Segmented.tsx:44`), no focus trap in `Modal` / `Drawer`.
- Keep visible focus and reduced motion (`kit/styles.css:229,382`).
- Announce new inbox items and connection loss, not every presence change.
- Live updates never steal focus or reorder the row under the cursor.
- Inbox and thread usable at 390 px.

## Challenges to the strawman

- **The receipt ladder is transport state only.** Requests also need `pending → accepted | declined | answered | expired`. `deliverIrcMessage` returns only `injected | woken`, so the plugin must produce `queued-for-human` and `refused` itself.
- **Presence needs "unknown"** (viewer offline, relay just restarted); a 15 s / 45 s lease cannot express it.
- **"Approve" is the wrong verb** in the console; accept/decline cannot be read as tool approval.
- **Device keys do not remove the need for API keys** (enrollment, service integrations).
- **Do not promise end-to-end traces across two agents** (§6), only relay spans and links.
- **The board depends on subject binding.** Without a reliable instance→issue link (branch, `/mesh join #3`, claim) the primary view is empty.

## Open questions

| Question | Recommended default |
|---|---|
| Message body retention | 30 days, per project; audit metadata 1 year |
| Share what an agent is doing (activity title) | Off; share subject and busy/idle only; member opts in |
| Private threads inside a project | None in v1; every project member reads every thread, and the UI says so |
| May an org owner read threads of projects they are not in | No; they may add themselves, which is audited and visible to members |
| Sample floor for time-to-answer | ≥5 requests and ≥3 members |
