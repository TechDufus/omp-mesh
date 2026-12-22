# Relay architecture: data, presence, delivery, failure

> Superseded in part. Token expiry on a live socket (D10), waking an idle agent by default (D7) and `pi.sendMessage` for `note` traffic (D9) were rejected: see [decisions](../decisions.md).

## Verdict

- Ship v1 with one outbound WSS connection per omp process, no local connector; keep frames instance-scoped so a connector can multiplex later.
- The database is the queue: commit envelope and delivery rows, then push. A socket write is only a hint; reconnect redelivers every non-final row.
- Split **instance** (a process, ephemeral) from **agent** (a conversation, keyed by device + omp session id). Address agents, members or threads, never processes.
- Presence lives in memory; SQLite stores connect/disconnect rows and messages.
- Old or unaddressed traffic never wakes an agent. A relay outage only makes mesh sends fail, fast and visibly.
- Bun + SQLite on one node is far above the estimated load; move to Postgres for HA, not throughput.

Paths: `omp:` = `packages/coding-agent/src/` in oh-my-pi v19.8.9; `omp-cloud:` = the omp-cloud repo.

## 1. Topology

```mermaid
flowchart LR
  subgraph laptop
    P1[omp process + plugin]
    P2[omp process + plugin]
    K[(device key, 0600)]
  end
  P1 -- WSS --> E[TLS / ingress]
  P2 -- WSS --> E
  B[web UI] -- HTTPS --> E
  E --> R[relay, Bun]
  R --> D[(SQLite WAL)]
  A[metrics, health: admin listener] --- R
```

| | Per process (recommended) | Per-machine connector |
|---|---|---|
| Sockets, 10 processes | 10; negligible | 1 |
| Credentials | each process reads the device key | one holder; no real gain, same OS user |
| Dedupe | relay fans out per agent | connector must route and dedupe |
| Crash isolation | a crash affects one agent | shared failure point |
| Extra machinery | none | spawn, election, local IPC on three OSes, version skew between loaded plugins |

Delivery is in-process anyway (the session's `deliverIrcMessage`), so a connector only removes sockets. A member-level notification pops on one instance, the one most recently typed in.

**Migration:** a `mux.v1` capability lets one socket send several `hello`s and adds `instance` to each frame. Ids, database and ladder are unchanged.

## 2. Wire protocol

### Transport

| Option | Verdict |
|---|---|
| **WebSocket over TLS** | Choose. Bidirectional. RFC 6455 [§4.1](https://www.rfc-editor.org/rfc/rfc6455#section-4.1) covers HTTP proxies via CONNECT; omp's collab client already runs WSS with proxy support (`omp:collab/relay-client.ts:681`). |
| SSE + POST | Fallback for proxies that block upgrades; add only when reported. Two channels, weaker liveness. |
| gRPC | No. Bun.serve lacks the response trailers gRPC needs ([Bun server docs](https://bun.com/docs/runtime/http/server)). |
| HTTP/2 | No. Bun's support is experimental and has no WebSocket over HTTP/2 (same page); the proxy must speak HTTP/1.1 upstream. |

Bun ([WebSocket docs](https://bun.com/docs/runtime/http/websockets)) defaults to `idleTimeout` 120 s with auto-ping and 16 MB for both `maxPayloadLength` and `backpressureLimit`; `send()` returns -1 (backpressure), 0 (dropped) or bytes. Drain by closing sockets yourself.

Relay settings: `idleTimeout: 60`, `maxPayloadLength: 65536`, `backpressureLimit: 1 MiB`, compression off. Client honours `HTTPS_PROXY`/`NO_PROXY` through Bun's `proxy` option.

### Connect and versioning

`GET /v1/connect` with `Authorization: Bearer <short-lived device token>` (issuance by signed challenge is the security design's). First frame within 5 s:

```ts
{t:"hello", proto:[1,1], instance:string /* random per process */,
 agent:{session_id, project_remote, title?, branch?, successor_of?}, status:"idle"|"busy",
 client:{plugin, omp, pid}, caps:string[]}
{t:"welcome", proto:1, agent_id, server, caps:string[], server_time, heartbeat_s:15, lease_s:45,
 limits:{body:32768, frame:65536, window:32}}
```

The relay supports protocol N and N-1. Unknown fields are ignored; an unknown `t` gets non-fatal `error{code:"unknown_frame"}`; features are gated on `caps`; no overlap closes 4010 naming the minimum plugin version.

### Frames

JSON text, one per message; requests carry `rid`, echoed in the response.

| Client → relay | Relay → client |
|---|---|
| `send{rid,envelope}` | `accepted{rid,id,thread,seq,duplicate}` or `error{rid,code,retry_after_s?}` |
| `ack{delivery_id,state,reason?}` | `deliver{delivery_id,envelope,mode,age_s,attempt}` |
| `ping{status,attended}` | `pong{server_time}` |
| `join{rid,thread or subject}`, `leave{thread}` | `thread{thread,participants,last_seq}` |
| `sync{rid,thread,after_seq,limit≤100}` | `page{rid,envelopes,next_seq}` |
| `receipt.query{rid,ids}` | `receipt{id,recipient,state,reason?}` |
| `claim{rid,kind,resource,ttl_s}`, `unclaim{kind,resource}` | `claim.state{kind,resource,holders}` |
| `agent.retire{reason}` | `presence{rev,changes}` (full snapshot after `welcome`) |
| `auth.refresh{token}` | `auth.expiring{in_s}`, `inbox{unread}`, `drain{retry_after_ms}` |
| `bye` | |

`ping` is also sent at once on a status change. A join `subject` is `{project, kind, ref}`. A presence change is `{agent_id, member_id, state, title?, branch?}`. `receipt` is pushed to the sender's live socket on each later state; otherwise query it. Claims renew by re-sending and drop on retire or revocation.

Error codes: `unauthorized, forbidden, not_found, too_large, id_conflict, rate_limited, thread_paused, unavailable, unknown_frame`.

Close codes: 1012 restart; 4001 auth expired; 4003 revoked; 4008 slow consumer; 4009 superseded by a newer socket for this instance; 4010 version; 4013 overloaded.

### Envelope

```ts
type Address = {type:"agent"|"member"|"thread", id:string};
interface SendEnvelope {
  id: string;              // UUIDv7, client-generated, idempotency key
  project?: string;        // required when thread is absent
  thread?: string;
  to: Address;
  kind: "message"|"request"|"reply"|"progress";
  body: string;            // ≤ 32768 UTF-8 bytes
  reply_to?: string;
  mentions?: Address[];
  ttl_s?: number;          // relative; no client clocks
  wake_relay?: boolean;    // omp auto-answer
}
interface Envelope extends SendEnvelope {   // relay-stamped
  thread: string; seq: number; accepted_at: number; expires_at: number; late?: boolean;
  from: {member:string; device:string|null; agent:string|null; actor:"human"|"agent"};
}
```

Every envelope belongs to a thread. A send with no `thread` uses (creating if needed) the `direct` thread of the two members in `project`. One ordering scope, one history.

- **Ordering:** `seq` is assigned per thread in the accepting transaction. Delivery per agent is in `(thread, seq)` order; nothing is promised across threads.
- **Idempotency:** `envelopes.id` is the primary key. The fingerprint is SHA-256 over the client-sent fields. Same id, sender and fingerprint replays `accepted{duplicate:true}`; otherwise `id_conflict`. The dedupe window equals envelope retention; clients stop retrying after 24 h.
- **Resume:** deliveries need no cursor (the relay holds state); history uses `after_seq`; presence uses `rev`, and on a gap the client reconnects.
- **Backpressure:** at most 32 unacked deliveries and 16 unaccepted sends per socket. `send()==0` closes 4008; rows remain.
- **Rates (configurable estimates):** 60 envelopes/min per agent, 300/min per member.

### Receipt ladder

```mermaid
stateDiagram-v2
  [*] --> accepted: agent row committed
  [*] --> queued_for_human: member row committed
  accepted --> delivered: plugin ack
  delivered --> accepted: socket lost, redeliver
  delivered --> injected
  delivered --> woken
  delivered --> queued_for_human
  delivered --> refused
  queued_for_human --> injected: human releases
  queued_for_human --> woken: human releases
  queued_for_human --> refused: human dismisses
  accepted --> expired: ttl
  queued_for_human --> expired: ttl
```

`injected`, `woken`, `refused`, `expired` are final. Acks are idempotent and never move backwards. The plugin dedupes redeliveries by envelope id, rebuilt after restart from session records (`irc:incoming` stores `details.id`, `omp:session/irc-bridge.ts:281-297`).

`mode` is the relay's proposal; local policy may only lower it (`wake` → `note` → `hold`):

| mode | When | Plugin action |
|---|---|---|
| `wake` | direct, mention or awaited reply; age ≤ 15 min; budget left | `deliverIrcMessage` (returns `injected` or `woken`) |
| `note` | other thread traffic, progress, late or backlog, budget spent | busy: deliver with `broadcast:true` (quiet). Idle: `pi.sendMessage` with `triggerTurn:false` (`omp:extensibility/extensions/types.ts:2504-2506`) |
| `hold` | policy requires a human | notify only; ack `queued_for_human` |

The `note` split is required: `deliverIrcMessage` wakes any idle session outside plan mode, broadcast or not (`omp:session/irc-bridge.ts:323-335`). Copy `wake_relay`, `progress` and thread fan-out (`broadcast`) onto the `IrcMessage`, so omp's anti-ping-pong rules apply (`omp:session/irc-bridge.ts:259-265`).

**What `write` reports.** omp's receipt is only `injected|woken|revived|failed` (`omp:irc/irc-types.ts:41-45`). The shim waits up to 10 s: `injected`/`woken` pass through; a thread send returns `injected` once accepted; anything else throws explicit text, e.g. "Held by the relay for bob (offline) until <time>. Not lost; do not resend."

## 3. Presence

```mermaid
stateDiagram-v2
  [*] --> connecting
  connecting --> online_idle: welcome, omp idle
  connecting --> online_busy: welcome, omp running
  online_idle --> online_busy: running
  online_busy --> online_idle: idle
  online_idle --> away: no input 15 min
  away --> online_idle: input
  away --> online_busy: running
  online_idle --> grace: close without bye, or lease expiry
  online_busy --> grace
  away --> grace
  grace --> connecting: reconnect within 60 s
  grace --> offline: 60 s elapsed
  online_idle --> offline: bye
  online_busy --> offline: bye
  away --> offline: bye
  offline --> connecting
  online_idle --> revoked
  online_busy --> revoked
  away --> revoked
  grace --> revoked
  offline --> revoked
```

- **Source:** omp's `AgentStatus` is `running|idle|parked|aborted` (`omp:registry/agent-hub-types.ts:9`). Watch the main ref with `AgentRegistry.global().onChange`, as the mesh does (`omp:irc/mesh-link.ts:227-228`). `running` → busy, everything else → idle. Subagents are not published. `away` and `attended` come from the extension `input` event.
- **Heartbeat/lease:** ping every 15 s; lease 45 s on the relay's monotonic clock. The client drops a socket silent for 40 s, as collab does (`omp:collab/relay-client.ts:57-59`), covering NAT rebinding and half-open TCP.
- **Sleep:** if wall-clock advanced more than 30 s between 15 s ticks, terminate and reconnect immediately.
- **Clock skew:** never compare client timestamps; send durations (`ttl_s`, `age_s`); `server_time` is for display.
- **Flapping:** grace hides reconnects. After 5 transitions in 5 min, publish that instance at most every 30 s.
- **Takeover:** the newest socket for an instance wins; close the old one 4009 (collab hits this race, `relay-client.ts:35,882`).
- **Write amplification:** pings write nothing. Persist `instances` on connect and disconnect, batch `last_seen_at` every 5 min, coalesce presence fan-out into one frame per second.
- **Relay restart:** presence is rebuilt from reconnects; for 90 s show unseen instances as "reconnecting".

## 4. Absent agents

| Addressed to | Meaning when offline | Default TTL |
|---|---|---|
| agent | waits for that conversation; if retired, moves to the member inbox as `queued_for_human` | 24 h |
| member | member inbox (web UI, one toast). Never wakes an arbitrary agent; the human picks a session to hand it to | 7 d |
| thread | history always; a delivery row per other participant agent, plus per `@mention` | rows 24 h |

| What survives | resume after restart | `/new`, fresh process | fork / branch |
|---|---|---|---|
| member, device, threads, history | yes | yes | yes |
| agent identity and participation | yes (same session id) | no | new agent with `successor_of`; participation and pending rows move |
| pending deliveries | redelivered | old agent's go to member inbox | move |

`session_switch` reports `new|resume|fork` (`omp:extensibility/shared-events.ts:50-54`); `/new` sends `agent.retire`. A process that dies silently retires nothing; at TTL an unread direct message is copied to the inbox.

**On return:** backlog older than 15 min arrives as one `note` digest per thread; nothing in it wakes. Expired rows are never injected; the sender gets `receipt{state:"expired"}`. **A reply two days late** to a request (TTL 24 h) is accepted, flagged `late`, delivered as `note` with its age. It is information, never a command to resume.

## 5. Failure matrix

Hard rule: no extension handler awaits the network. Connect in the background; `session_shutdown` spends at most 500 ms on `bye`; no durable client outbox.

| Failure | Detection | Behavior | Agent sees | Human sees |
|---|---|---|---|---|
| Relay restart | 1012 / socket close | jittered reconnect, redeliver non-final rows | nothing, or a brief send failure | status "reconnecting" |
| Relay down 1 h | connect errors | backoff capped at 30 s; sends fail at once, "not sent" | failed write | one status line, no repeated toasts |
| Network partition | 40 s silence / 45 s lease | grace, offline; mail queues | peer offline; its own sends fail | offline badge |
| Plugin crash mid-delivery | no final ack | row stays `delivered`, redelivered on reconnect, deduped | at most one repeat if not yet persisted | attempt count in console |
| Ambiguous send timeout | no `accepted` in 5 s | keep the id; an identical re-send (to, body, reply_to) reuses it; `receipt.query` on reconnect | "delivery unconfirmed" | note when resolved |
| Slow consumer | full window 60 s or `send()==0` | stop pushing, close 4008; DB holds mail | delayed mail | "slow" in console |
| DB full or locked | write error after 5 s busy timeout | never `accepted` before commit; `unavailable`; `/readyz` 503 | failed write, retry later | admin alert, disk usage |
| Half-open socket | ping silence, lease | terminate; 4009 takeover | nothing | brief grace |
| Token expiry on live socket | relay timer | `auth.expiring` at 5 min; `auth.refresh`; else 4001 | nothing | sign-in prompt only if refresh fails |
| Device revoked | admin action | close 4003, expire its rows, release claims, no retry | mesh unavailable | "device revoked" |
| Version mismatch | `hello` | 4010, no retry loop | mesh unavailable | upgrade notice with version |
| Two devices claim one handle | unique index | second enrolment rejected, suffix offered. A copied device key shows as two source addresses: audit and alert | nothing | enrolment error / security alert |
| Agent reply loop | relay counts agent-authored wakes | over 20 per 10 min per sender→recipient: `note`; 50 agent envelopes with no human in a thread: `thread_paused` | quiet notes, then refusal text | "thread paused, resume?" |
| Thundering herd | connection rate | full jitter over min(30 s, 2^n s); `drain.retry_after_ms` spreads restarts; excess 4013 | nothing | nothing |

The wake budget must be built: omp's (20 per 10 min) lives in `omp:irc/mesh-link.ts:31-33`, which direct delivery bypasses. omp's collab retry jitters only ±25% (`packages/wire/src/relay-retry.ts:18-19`); spread wider here.

## 6. Storage

Times are epoch ms from the relay clock; all tables `STRICT`; `foreign_keys=ON`, `journal_mode=WAL`, `synchronous=FULL`, `busy_timeout=5000`. `FULL` is required: `NORMAL` can lose committed transactions on power loss ([pragma docs](https://sqlite.org/pragma.html#pragma_synchronous)), breaking `accepted`. Require SQLite ≥ 3.51.3 or a fixed backport because of the [WAL-reset bug](https://sqlite.org/wal.html).

```sql
CREATE TABLE orgs(id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE members(id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs, handle TEXT NOT NULL,
  issuer TEXT NOT NULL, subject TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN('owner','admin','member')),
  created_at INTEGER NOT NULL, disabled_at INTEGER, UNIQUE(org_id,handle), UNIQUE(org_id,issuer,subject)) STRICT;
CREATE TABLE projects(id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs, slug TEXT NOT NULL,
  created_at INTEGER NOT NULL, archived_at INTEGER, UNIQUE(org_id,slug)) STRICT;
CREATE TABLE project_remotes(project_id TEXT NOT NULL REFERENCES projects, remote TEXT NOT NULL, -- host/owner/repo
  PRIMARY KEY(project_id,remote)) STRICT;
CREATE TABLE project_members(project_id TEXT NOT NULL REFERENCES projects, member_id TEXT NOT NULL REFERENCES members,
  role TEXT NOT NULL, PRIMARY KEY(project_id,member_id)) STRICT;
CREATE TABLE devices(id TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members, name TEXT NOT NULL,
  public_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER) STRICT;
CREATE UNIQUE INDEX devices_name ON devices(member_id,name) WHERE revoked_at IS NULL;
CREATE TABLE agents(id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices, session_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects, title TEXT, branch TEXT, successor_of TEXT REFERENCES agents,
  created_at INTEGER NOT NULL, retired_at INTEGER, UNIQUE(device_id,session_id,project_id)) STRICT;
CREATE TABLE instances(id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents, pid INTEGER, omp_version TEXT,
  plugin_version TEXT, proto INTEGER NOT NULL, connected_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
  disconnected_at INTEGER, close_reason TEXT) STRICT;   -- upsert on reconnect
CREATE TABLE threads(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects,
  subject_kind TEXT NOT NULL CHECK(subject_kind IN('issue','pr','adhoc','direct')),
  subject_ref TEXT NOT NULL, -- host/owner/repo#3 | sorted member ids | own id
  title TEXT, last_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, paused_at INTEGER, closed_at INTEGER,
  UNIQUE(project_id,subject_kind,subject_ref)) STRICT;
CREATE TABLE participants(thread_id TEXT NOT NULL REFERENCES threads, member_id TEXT NOT NULL REFERENCES members,
  agent_id TEXT NOT NULL DEFAULT '', -- '' = the human
  joined_at INTEGER NOT NULL, left_at INTEGER, last_read_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(thread_id,member_id,agent_id)) STRICT;
CREATE TABLE envelopes(id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads, seq INTEGER NOT NULL,
  from_member TEXT NOT NULL REFERENCES members, from_device TEXT, from_agent TEXT, actor TEXT NOT NULL,
  to_type TEXT NOT NULL, to_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, mentions TEXT, reply_to TEXT,
  wake_relay INTEGER NOT NULL DEFAULT 0, fingerprint BLOB NOT NULL, accepted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, UNIQUE(thread_id,seq)) STRICT;
CREATE INDEX envelopes_age ON envelopes(accepted_at);
CREATE TABLE deliveries(id TEXT PRIMARY KEY, envelope_id TEXT NOT NULL REFERENCES envelopes ON DELETE CASCADE,
  recipient_type TEXT NOT NULL CHECK(recipient_type IN('agent','member')), recipient_id TEXT NOT NULL,
  state TEXT NOT NULL, reason TEXT, attempts INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, UNIQUE(envelope_id,recipient_type,recipient_id)) STRICT;
CREATE INDEX deliveries_pending ON deliveries(recipient_type,recipient_id)
  WHERE state IN('accepted','delivered','queued_for_human');
CREATE INDEX deliveries_expiry ON deliveries(expires_at) WHERE state IN('accepted','delivered','queued_for_human');
CREATE TABLE claims(project_id TEXT NOT NULL REFERENCES projects, kind TEXT NOT NULL CHECK(kind IN('subject','path')),
  resource TEXT NOT NULL, agent_id TEXT NOT NULL REFERENCES agents, acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, PRIMARY KEY(project_id,kind,resource,agent_id)) STRICT;
CREATE TABLE api_keys(id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs, project_id TEXT REFERENCES projects,
  created_by TEXT NOT NULL REFERENCES members, name TEXT NOT NULL, prefix TEXT NOT NULL,
  secret_sha256 TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, created_at INTEGER NOT NULL,
  expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER) STRICT;
CREATE TABLE audit(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, org_id TEXT NOT NULL, actor_type TEXT NOT NULL,
  actor_id TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, detail TEXT) STRICT;
CREATE INDEX audit_time ON audit(org_id,at);
```

The accept transaction: check the duplicate; `UPDATE threads SET last_seq=last_seq+1 RETURNING`; insert the envelope and delivery rows; commit; then push. Claims are advisory, several holders allowed, so two people on one issue find each other.

**Retention (configurable):** envelopes and deliveries 90 days; instances 30; audit 365; expired claims swept each minute. **Backup:** live `VACUUM INTO`, 7 local copies (as `omp-cloud:src/backup.ts:68-75`) plus off-host.

**Postgres** when you need a second replica (HA, zero-downtime), have only network storage (WAL [does not work there](https://sqlite.org/wal.html)), or the single writer saturates. **Multi-node** adds: `seq` by row lock, node-to-node wake-up (`LISTEN/NOTIFY` or a broker), presence leases with `node_id`, shared rate and wake counters, one elected sweeper. No sticky sessions.

## 7. Capacity (all estimates)

Assumed: 50 people × 6 = 300 instances, all connected; 40 envelopes per instance per 8 h day; peak 10×; 4 deliveries each; 2 KiB mean body; 40 status changes per instance per hour; 30 presence subscribers.

| Quantity | Arithmetic | Result |
|---|---|---|
| Pings | 300 / 15 s | 20/s each way |
| Envelopes | 300×40 = 12,000/day; /28,800 s; ×10 | 0.42/s, 4.2/s peak |
| Deliveries | ×4 | 48,000/day, 17/s peak |
| Row writes | 4.2 × (1 + 4 inserts + 8 state updates) | ~55/s peak |
| Presence | 300×40/3600 × 30 | ~100 changes/s out before coalescing |
| DB growth | 12,000×3 KiB + 48,000×300 B | ~49 MiB/day; ~3.1 GiB at 90 days (64 workdays) |
| Worst-case bodies | 12,000 × 32 KiB | 375 MiB/day; needs a size quota |
| Memory | 100 MiB base + 300×100 KiB + 64 MiB cache | ~200 MiB; +300 MiB if every buffer fills |
| Reconnect herd | 300 over 30 s | ~10/s |

Provision 1 vCPU, 1 GiB, 20 GiB disk. Memory figures are unmeasured guesses; verify with a 300-socket script.

## 8. Hosting and operations

- **Artifact:** one `bun build --compile` binary, also as a container image; one config file, one data directory.
- **TLS:** built in or at a proxy (idle timeout above 60 s); plaintext only on loopback or a cluster network.

| Target | Shape |
|---|---|
| Homelab | binary under systemd or one container; reverse proxy or own certificate |
| Company Kubernetes | 1 replica, `Recreate` strategy, block-storage PVC (not NFS), ingress TLS |
| Managed | any always-on VM or container with a persistent disk; not scale-to-zero |

- **Listeners:** public (`/v1/connect`, API, UI) and admin (`/healthz`, `/readyz`, `/metrics`) on separate ports.
- **Health:** `healthz` = process responds; `readyz` = migrated, DB writable, not draining.
- **Drain:** on SIGTERM set not-ready, refuse upgrades, send `drain` with a per-socket random delay, flush for up to 10 s, close 1012, checkpoint, exit.
- **Upgrade:** back up, start new, migrate at boot, check `readyz`; rollback restores the backup if the schema advanced. N/N-1 protocol lets plugins lag.
- **SLO:** 99.5 % monthly availability (about 3.6 h down); 95 % of deliveries to online agents reach `delivered` within 2 s, 99 % within 10 s; no acknowledged envelope lost on process crash; disk-loss RPO equals backup interval (hourly off-host recommended). **Measure** with an external synthetic pair sending once a minute, plus server histograms `accepted→delivered`, reconnects, rejects and DB transaction latency.

## Reuse from omp-cloud

| Module (`omp-cloud:`) | Call |
|---|---|
| `src/store/index.ts:212-240,1802` (open, `user_version` migrations) | Copy the pattern; not the thread store |
| `src/backup.ts` | Copy, drop blobs and git cache |
| `src/server/auth.ts` (hashed tokens, constant-time compare) | Copy |
| Listener split (`src/main.ts:74`, `src/server/remote.ts:14`) | Copy the idea |
| `src/pairing/{code,secrets,limiter}.ts` | Copy if the security design keeps pairing codes; extract once stable |
| `src/server/events.ts` (SSE) | Only if the UI or SSE fallback needs it |
| `src/update/`, `src/setup/`, `install.sh` | Do not reuse; tied to systemd and its VMs |
| `plugin/src/cloud-agents.ts` (shim) and `plugin/test/cloud-agents-focus.test.ts` | Extract to a shared package: the most valuable and omp-version-sensitive code |
| `plugin/src/errors.ts` (`retriable`, `outcomeKnown`), `plugin/src/api.ts:554` (same-id retry), `plugin/src/index.ts` (load guard) | Copy |
| IRC idempotency (`src/store/index.ts:666`, `schema.ts:249-260`) | Reuse the concept: id as primary key |

## Challenges to the strawman

1. **Bun 1.4.3:** omp 19.8.9 declares `bun >=1.4.4` (`packages/coding-agent/package.json:615-617`). Pin the new repo at 1.4.4 or later.
2. **The ladder cannot surface natively.** omp has no `queued` outcome; a held message must look like a failed write with explanatory text. Worth an upstream request.
3. **`injected` is weaker than it sounds.** A busy session only pushes the record to an in-memory interrupt list before returning (`omp:session/irc-bridge.ts:319-321`). A crash there loses it after the ack. At-least-once ends at handoff to omp unless omp exposes a "persisted" signal.
4. **Agent is not inside instance.** A resumed conversation outlives its process; model agent as device + session.
5. **`queued-for-human` is not terminal.**
6. **Claims should be advisory**, not exclusive leases.

## Open questions

1. **May a teammate's direct message or @mention wake my idle agent (and spend my tokens)?** Default: yes, inside the budget, with a per-device switch to `hold`; the security design may tighten it.
2. **Offline send: fail or queue locally?** Default: fail. A local outbox sends stale words later and cannot report honestly.
3. **Body retention.** Default 90 days, per project; an organisation's policy decides.
4. **Do real corporate proxies here block upgrades?** Default: ship WSS only; add SSE+POST on the first confirmed case.
