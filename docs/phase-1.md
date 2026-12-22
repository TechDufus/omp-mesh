# Phase 1: layout and wire protocol

Status: **proposed**, not built. Two machines, one person. Goals and tests: [roadmap](roadmap.md). Background: [architecture](architecture.md), [isolation](isolation.md).

## Safety layers (D34)

Each layer copies something omp already does. A lower layer never relies on a higher one having worked.

| Layer | omp's own version | Here |
|---|---|---|
| 1. What cannot be said | collab's host decides per frame what a guest may do | No frame asks a machine to run anything. Every frame is parsed against a fixed shape on both sides; anything else is refused |
| 2. Who may talk | the same | The relay stamps the sender from the socket and checks device, member and project on every frame. The recipient checks again |
| 3. Where it leaves | URL writes are refused inside the URL layer, not in the tool | The stand-in session is the only door to a teammate. Bound, not held, right project: decided there |
| 4. What it may cost | the local mesh's wake budget, counted by the recipient | The same place, with the stricter numbers of D19 ([limits](#limits)) |
| 5. When in doubt | a crashed or slow `tool_call` handler blocks the call | Unreadable state, unknown parent, no interface to ask in: no mesh, or held |
| 6. The wall | `--profile` | A relay pinned to a profile and daemon directory connects from nowhere else (D35) |
| 7. Seatbelt | restricted folders: resolved paths for file tools, the working directory for commands | Resolved paths for file tools, a text scan for `bash` and `eval`. It can only add a hold |

## Repository

```text
packages/
  protocol/   frames, envelope, limits, address and remote parsing; no dependencies
  relay/      one Bun binary: server, SQLite store, presence, admin commands
  plugin/     the omp extension, bundled to one file
test/
  harness/    isolated omp and fake model, moved out of spikes/native-refs
  e2e/        one file per "Done when" item, two isolated omps and a real relay
```

A Bun workspace, TypeScript, tests with `bun test`. The plugin is bundled because an installed plugin meets a compiled omp with no `node_modules`; `@oh-my-pi/*` stays external and is served by omp.

| Plugin file | Owns |
|---|---|
| `binding.ts` | Which relay and project a conversation has; saving, restoring and inheriting it |
| `hold.ts` | Whether a conversation is held, and why. The only place that decides |
| `link.ts` | The socket: connect, prove identity, retry, never block a handler |
| `peers.ts` | Stand-in sessions, and the only call that sends |
| `inbound.ts` | Checks, wake budget, handing to omp, confirming it was recorded |
| `commands.ts` | `/mesh connect`, `bind`, `project`, `status`, `release`, `off` |

### From omp-cloud

| Module | Use |
|---|---|
| `src/store/index.ts` open and migrate, `src/backup.ts` | Copy the pattern |
| `src/server/auth.ts`, `src/pairing/{code,limiter}.ts` | Copy: hashed secrets, constant-time compare, one-time code, attempt limits |
| `plugin/src/repo-key.ts` `normalizeRemote` | Copy as is |
| `plugin/src/cloud-agents.ts` | Copy only the members that delivery and `wait` need. A shared package means changing omp-cloud, so that waits until this one is stable |

## Signing in

There is no console yet, so the code comes from the relay's command line: `omp-mesh-relay invite --member me`.

```mermaid
sequenceDiagram
  participant P as Plugin
  participant R as Relay
  Note over P,R: Once per machine and relay
  P->>R: POST /v1/enroll {code, public_key, device_name}
  R-->>P: {device_id, member, projects}
  Note over P,R: Every connection
  P->>R: hi {proto, nonce}
  R-->>P: challenge {nonce, relay_key, signature}
  Note over P: Pinned relay key? Otherwise stop. Nothing named yet
  P->>R: hello {device, instance, agent_key, project, status, signature}
  R-->>P: welcome {address, peers, limits}
```

- The code is `ompm1:<id>:<secret>:<relay key fingerprint>@<address>`: single use, 10 minutes, stored hashed. The fingerprint pins the relay before anything is sent to it.
- The device makes its own Ed25519 key, stored with mode 0600 in that relay's folder. Both signatures cover a fixed label, both nonces and the relay key, so neither can be replayed elsewhere.
- `agent_key` is SHA-256 over the relay key and omp's session id. The same conversation always gets the same address, a fork gets a new one, and the session id is never sent.
- Plain `ws://` is accepted on loopback only.

## Addresses

`member@handle`. The first conversation on a device takes the device name (`me@laptop`), later ones `me@laptop-2` and so on. A handle is released seven days after its conversation was retired or last seen, so a message cannot reach the wrong conversation. Resuming after that may give a new address.

## Frames

JSON text, one per message, at most 64 KiB.

| Plugin to relay | Relay to plugin |
|---|---|
| `hi`, `hello` | `challenge`, `welcome` |
| `send {envelope}` | `accepted {id, duplicate}` or `error {id, code, text}` |
| `ack {delivery, state, reason?}` | `deliver {delivery, envelope, age_s}` |
| `status {state}` every 15 s and on change | `presence {peers}`, always the full list for the project, offline conversations included |
| `project {name}` | `welcome` again, for the new project |
| `retire` on `/new`, `bye` on exit | `receipt {id, state, reason?}`, `drain {retry_after_ms}` |

```ts
interface SendEnvelope {
  id: string;        // UUIDv7 made by the sender; the relay's primary key
  to: string;        // "me@laptop"
  body: string;      // at most 32 KiB
  reply_to?: string;
  progress?: boolean;
  hops: number;      // 0 after a person typed, else one more than the message that caused this
  ttl_s?: number;    // default and maximum 24 h
}
interface Envelope extends SendEnvelope {  // added by the relay, never read from the sender
  from: { member: string; address: string };
  project: string;
  accepted_at: number;
  expires_at: number;
}
```

- **Compatibility.** The relay speaks version N and N-1. An unknown field is dropped and never forwarded; an unknown frame gets an error. `sig`, `enc` and `key_id` are reserved for signed and sealed messages.
- **Errors:** `bad_frame, forbidden, not_found, too_large, id_conflict, rate_limited, unavailable`. An address in another project is `not_found`, not `forbidden`.
- **Close codes:** 1012 restart, 4003 revoked, 4008 too slow, 4009 replaced by a newer connection, 4010 version. 4003 and 4010 are not retried.

## Delivery

1. The relay stores the envelope and its delivery in one transaction, then answers `accepted`, then pushes.
2. The same id with the same content is answered `accepted` again; with other content, `id_conflict`.
3. The plugin acknowledges `injected` or `woken` only when omp has written the message into the session file. Until then a reconnect sends it again, and the plugin drops ids already recorded there. That is what "arrives once" rests on.
4. A send with no `accepted` in 5 seconds reports "unconfirmed" and is retried under the same id. While the relay is down a send fails at once: "not sent".
5. The plugin takes a message only from its own member. Phase 2 replaces this check with the lanes.

### When the recipient is offline

A message belongs to a conversation, not to a machine.

| Case | What happens |
|---|---|
| Writing to an offline conversation | It stays in `presence` as offline, with a stand-in, until it is retired or unseen for seven days. The write is stored, and the sender's model reads: "Stored. me@laptop is offline; it arrives when that conversation is resumed, until <time>. Do not resend" |
| That conversation is resumed in time | Delivered once, under the limits below |
| The laptop opens with a fresh omp instead | The new conversation has another address and does not receive it. The person sees "1 message is waiting for me@laptop: resume that conversation to read it". The text is not shown to the model |
| `/new` with deliveries still open | `retire` ends them as `refused`, reason "conversation ended", and the sender is told |
| 24 hours pass | `expired`, and the sender is told |

Nothing is moved to another conversation automatically. An inbox to do that by hand comes with the console.

### Limits

D19 applies unchanged, enforced by the recipient's plugin. Your own devices are not exempt: two of your agents can loop as well as two people's.

| Limit | Value | Beyond it |
|---|---|---|
| Model runs caused by one member | 6 per 10 minutes | waits, as below |
| Model runs caused by the mesh | 30 per hour | waits |
| `hops` | 4 | waits |
| Age of a message that may start a run | 10 minutes | waits |

"Waits" means state `held`: the person sees a notice, no model starts, and the message enters the conversation with their next prompt. The sender is told it is held. `hops` is stated by the sending plugin, so a faulty sender can understate it; the run limits do not depend on it.

Tables: `members, projects, project_remotes, project_members, devices, enroll_codes, agents, envelopes, deliveries, audit`, as in the [relay research](research/04-relay-architecture.md) without threads, claims and API keys. Presence is in memory.

Relay commands: `serve, project, member, invite, devices, revoke, backup`. They reach the running relay over a Unix socket in its data directory, which is how a revoked device is closed at once.

## On your machine

```text
<omp agent dir>/omp-mesh/relays/<relay key fingerprint>/
  relay.json     address, relay key, device id, optional pinned profile and daemon directory
  device.key     mode 0600
  bindings.json  host/owner/repo to project, each approved by you
```

The binding and the hold are written into the conversation itself with `pi.appendEntry`. A fork copies them. A child that has a parent but no such record gets no mesh.

## Not in phase 1

Other people, threads, automatic answers, the push gate, secret scanning, claims, the console, API keys.

## To verify first while building

- A bundled plugin loads in the compiled omp and shares its registry.
- Fork, branch and handoff copy custom entries, or leave a parent we can see.
- The message id appears in the session file soon after omp accepts it, in a busy session too.
- A waiting message can enter with the person's next prompt. omp starts a model run when a message reaches an idle session, and teammate text may not go through `pi.sendMessage` (D9), so it has to be handed over just after that prompt's run has begun.
