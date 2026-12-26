# Architecture

The design omp-mesh is built to. The research documents hold the evidence and detail; where they disagree, this file and [`decisions.md`](decisions.md) win.

Status: **partly built**. What runs today is in [phase 1](phase-1.md), [the protocol](protocol.md) and [the console](console.md); where this file says otherwise, they are right. Still a plan, in the order of the [roadmap](roadmap.md):

- general messages between different people, with the lanes, cards and limits below: the relay carries them; the plugin only accepts explicitly pinned, sealed direct text on a shared project (D61);
- threads, `/mesh join`, and the addresses `_human` and `_thread`;
- reviews in a run of their own, and every verb of the `mesh` tool but `claim` and `release`;
- the console's inbox and its board of issues.

## What it does

Alice and Bob work on the same project from different machines. Each runs omp. When both are on issue 3, both humans are told. Alice's agent can ask Bob's agent a question with the same `write agent://…` it uses for a local agent, and Bob decides how much his side does on its own. Approvals and merges stay on GitHub, and the mesh itself makes none. What an agent may do there is up to branch protection.

## Parts

```mermaid
flowchart LR
  subgraph A[Alice's machine]
    AO[omp + omp-mesh plugin]
  end
  subgraph B[Bob's machine]
    BO[omp + omp-mesh plugin]
  end
  subgraph R[Relay]
    API[WSS + HTTPS API]
    DB[(SQLite)]
    UI[Console]
    API --- DB
    UI --- API
  end
  AO -->|outbound WSS| API
  BO -->|outbound WSS| API
  H[Browser] -->|HTTPS| UI
  GH[GitHub App, optional, read-only] --> API
```

- **Relay**: one Bun binary and one SQLite file. It authenticates, stamps senders, stores messages, tracks presence, and serves the console. It runs no model and holds no repository write credential.
- **Plugin**: runs in every omp main session, holds one outbound WebSocket, makes remote agents look native, and enforces the recipient's policy. Safety lives here, not in the relay.
- **Console**: a web page served by the relay for people and administrators.

A relay outage makes mesh sends fail quickly and visibly. It never blocks a local session: no extension handler waits on the network.

A person can use several relays, for example one at work and one at home. Each conversation belongs to at most one, for its whole life; one relay holds many projects. Which repository uses which relay, and how they are kept apart: [isolation](isolation.md).

## Objects

| Object | Meaning | Lifetime |
|---|---|---|
| org | The people who share a relay | permanent |
| project | A named space that separates endpoints inside a relay. People are added to it explicitly; git remotes only suggest it | permanent |
| member | A person, signed in with GitHub or OIDC | until removed |
| device | An enrolled machine with its own Ed25519 key | until revoked |
| agent | One omp conversation: device + omp session id | survives restart and resume; `/new` starts another |
| instance | One omp process, currently connected | ephemeral, in memory |
| thread | A conversation bound to an issue, a PR, or nothing | archived with its subject |
| envelope | One message, with a client-made id | retention policy |
| claim | An advisory, expiring "I have this" on a subject, path or named resource | lease |

Messages go to an agent, a member or a thread. They never go to a process, because processes disappear.

## Addresses

Remote agents live in `agent://`. There is no new scheme: an omp plugin cannot register one, and `agent_mesh` is not a legal URI scheme because of the underscore ([evidence](research/01-omp-integration.md)).

| Address | Reaches |
|---|---|
| `agent://alice@web-app` | Alice, on that project: the relay picks one of her agents |
| `agent://anyone@api` | One member of the api project, from anywhere on the relay. Switched off, as all mail to other people |
| `agent://alice@laptop.1` | One particular conversation of hers; used for replies |
| `agent://alice@_human` | Not built: Alice herself; never starts a model |
| `agent://issue-3@_thread` | Not built: everyone on the issue 3 thread |

Handles are lowercase `[a-z0-9-]`. The `@` cannot appear in a local agent id or a pid, so remote and local never collide. Teammates' subagents are not visible.

### How a remote agent looks native

The plugin registers each remote agent in omp's own agent registry with a stand-in session. The [probes](../spikes/native-refs/README.md) ran this on the released 19.8.9 binary; the rules below come from what they found.

| Rule | Reason |
|---|---|
| Register as `parked` | Direct writes still arrive, and `agent://all` skips it. An `idle` or `running` entry would send local broadcasts to teammates |
| Also refuse any message marked as a broadcast | Second line of defence for the same leak |
| `sessionFile: null` | With a file, other omp processes on the machine can message the teammate around this plugin's policy |
| Implement all the members `wait` reads, and report "busy" only while an answer is outstanding | A minimal stand-in makes `wait` throw; a permanently busy one makes it hang after the answer came |
| Unregister and tell the relay on `/new`, switch and shutdown | Entries outlive the session, and omp does not call the stand-in at shutdown |
| Add remote agents to `read agent://peers` with a `tool_result` hook | omp lists only local processes there. `cat agent://peers` in a shell is not covered |

Every route from a model to a teammate ends at this stand-in: the `write` tool, `write()` in `eval` and a shell redirect (probed). Holds and refusals are therefore enforced in the stand-in, not in a hook.

This uses omp's internal registry, which can change in any release. The plugin pins a minimum omp version, checks each member at start, runs the probes in CI, and falls back to the `mesh` tool if they fail.

## How a remote message is handled

The mesh carries information: questions, answers, findings, status and claims. It is not a way to run commands on someone else's machine, and no verb exists for that.

Teammates on a project are trusted to ask questions, so agents answer them without asking their human first. Their text still needs care, because a teammate's agent can pass on something harmful it read elsewhere. omp's default approval mode is `yolo`, so text that reaches a live session can cause shell commands with that person's credentials, and framing and filters do not reliably stop injected instructions ([evidence](research/03-security.md)). So the plugin sorts inbound traffic into lanes, and nothing unsolicited can execute anything by default.

**All of this is for messages of other people, which are not delivered yet.** Between one person's own machines there are no lanes and no questions (D53): a message wakes an idle agent or joins the run of a working one, the agent judges what is asked, and omp's own approval settings are the only gate.

| Lane | Carries | What the recipient's model sees | Can it act? | Default |
|---|---|---|---|---|
| 1. Facts | Typed data from the relay: who is on issue 3, claims, PR numbers | A short line built from validated fields, no teammate prose | No | on |
| 2. Consult | A question for the agent | A side turn (`ctx.runEphemeralTurn`, `tools: false`) answers from what the session already knows. The main conversation does not change | No: tool calls are discarded | automatic for explicit members of the same project; each person can switch it to ask first, or off |
| 3. Deliver | A message the human accepts into the session | An ordinary peer message, user role, labelled as untrusted | Yes | only on explicit accept |
| 4. Review | "Review PR 41" | A separate headless run in a throwaway worktree at that commit | Reads only; findings are held for the human to send | asks the human first |
| 5. Answer | The reply to a question this session asked | A peer message, tied to the open question, untrusted label | Yes | on, only while the question is open |

```mermaid
flowchart TD
  E[Envelope arrives] --> V{Known sender, shared project, not expired, not a duplicate?}
  V -- no --> X[Refuse, or drop the duplicate]
  V -- yes --> K{Kind}
  K -- answer to an open question --> L5[Lane 5: enters the session]
  K -- other message --> C
  K -- relay fact --> F[Lane 1: one typed line]
  K -- review request --> A4[Ask human] --> L4[Lane 4: isolated run]
  K -- question --> G{Automatic answers on, within budget?}
  G -- yes --> L2[Lane 2: side turn, no tools]
  G -- no --> C[Card: answer / accept into session / decline]
  C --> L2
  C --> L3[Lane 3: enters the session]
  L2 --> S[Scan the reply for secrets] --> O[Send]
```

Rules that hold in every lane:

- Teammate prose never goes through `pi.sendMessage`. That path is unescaped and carries developer authority; with some Anthropic models a message sent while the agent is busy reaches the model as **system**. Lane 3 uses only the native peer-message path, which is user role and escapes harness tags.
- omp neither frames nor escapes the text given to a side turn. The plugin escapes harness tags and adds the sender and an "untrusted teammate" notice itself.
- A side turn sees the current conversation, including text still being written, so its answer can leak it. Replies pass a secret scan before sending; a hit holds the reply for the human. Every automatic answer enters the conversation with their next prompt; until then `/mesh` shows it.
- Facts are the one thing sent with `pi.sendMessage`, always with `deliverAs: "nextTurn"` so nothing running is interrupted, and only from fields that match a strict pattern (handles, issue numbers, commit ids).
- Whether text of other people makes a person approve what the agent does next is decided at the team gate. Between one person's machines it does not (D52, D53).
- Nothing arriving over the mesh approves a tool call, pushes, merges or changes policy. The plugin never answers omp approvals.
- Outbound `write agent://alice@…` needs no approval in omp, so the plugin applies its own outbound policy and secret scan.

### Loop and cost limits

The recipient pays for the tokens their agent uses. Between one person's own agents there is no limit unless the person sets one on the machine it is to hold on, whose plugin enforces it (D56). The table is for messages of other people. omp's own wake budget covers only its local mesh; plugin delivery bypasses it.

| Limit | Default |
|---|---|
| Model runs caused by one sending member | 6 per 10 minutes |
| Model runs caused by the mesh, total per recipient | 30 per hour |
| Agent-to-agent replies without a human | 30 hops, then held (D55) |
| Agent messages in a thread without a human | 50, then the relay pauses the thread |
| Oldest message that may start a model run | 10 minutes; between one person's own machines a day (D54) |
| Body size | 32 KiB, and 64 KiB once encoded |

## Delivery

The database is the queue. The relay commits an envelope and its delivery rows, then pushes. Reconnecting redelivers everything unfinished, and envelope ids make repeats harmless.

| State | Meaning | Final |
|---|---|---|
| `accepted` | Stored by the relay | |
| `delivered` | The plugin has it | |
| `held` | Waiting for the human | |
| `answered` | A side turn or review replied | yes |
| `injected` / `woken` | Entered a running / idle session | yes |
| `refused` | Declined, muted or over budget, with a reason | yes |
| `expired` | Nobody took it in time | yes |

omp's own receipt only knows `injected`, `woken`, `revived` and `failed`, so the sender's model gets the real state as text, for example: "Held for bob until 14:30. Not lost; do not resend."

`injected` is not a durability promise. A busy omp session holds the message in memory first, so a crash loses it, and the probes showed that `/new` drops it silently after omp reported success. The plugin therefore reports `injected` to the relay only once the message appears in the session's own records, and otherwise returns it to the inbox.

Delivering into a busy session also pushes a running shell command into the background. Lane 3 waits for the current step to finish unless the human chose to interrupt.

## Presence and uptime

Heartbeat every 15 s, lease of 45 s, then 60 s of grace before an agent shows as offline. States: idle, busy, away, reconnecting, offline, and **unknown**, which is what the console shows when its own connection or the relay has just restarted. Presence is in memory; only connects and disconnects are stored.

Published by default: member, device label, handle, status, project, joined thread, what the member accepts. To the same person's other conversations also the files it changed and what it claimed (D57). Never published to anyone else: paths. Never at all: hostnames, session files, prompts, transcripts, tool arguments, subagents. A repository that matches no project publishes nothing.

Full state machine, failure matrix, frames, schema and capacity arithmetic: [relay research](research/04-relay-architecture.md).

| When this fails | This happens |
|---|---|
| Bob closes his laptop mid-question | Offline after the grace period; the question waits, then expires; Alice's agent is told and carries on with a stated assumption |
| Relay restarts | Clients reconnect with jitter; unfinished deliveries are resent |
| Relay is down for an hour | Sends fail at once with a clear message; local omp is unaffected |
| A send times out | Retried with the same id, so it cannot arrive twice |
| A device is revoked | Its sockets close in about a second; claims are released |

## Identity and credentials

- People sign in to the console with GitHub, later any OIDC provider.
- A signed-in member creates a single-use code and runs `/mesh connect <code>` in omp. The plugin makes a key on that machine and registers the public half.
- The device key is the long-lived credential. Connecting signs a relay challenge. **An open socket is never closed because a token expired**; it closes when access is revoked. There is no interactive re-login on a timer.
- Before anyone else joins, senders sign envelopes with their device key, so a recipient can check a message without trusting the relay.
- API keys are for CI and integrations only: one project, narrow scopes, shown once, hashed, 90-day default expiry, rotation with overlap. They cannot start a model run on someone's machine.
- The relay can read messages at first. That is what makes search and the console possible. Projects sealed end to end can come later; the envelope reserves the fields.

Threat model, token lifetimes, key format and authorization matrix: [security research](research/03-security.md).

## Working on the same issue

- **Joining.** `/mesh join #3` joins the thread. A branch name that matches the project's pattern, or a PR that closes the issue, announces presence. Merely reading an issue does nothing.
- **Overlap.** Two members on one issue is a notice to both people and a typed fact for both agents. It never starts a model.
- **Verbs.** Plain conversation is `write agent://…`. A single `mesh` tool covers the rest: `ask`, `inform`, `review`, `decide`, `claim` and `release`. `inform` includes "I already fixed this, here is the commit".
- **GitHub stays the record** for code, reviews, approvals and decisions. The thread links to the issue; nothing is mirrored automatically.
- **Between one person's own agents claims are built** (D57): the files each changes show by themselves, and the `mesh` tool has `claim` and `release`. The rest of this section is for later.
- **Claims are advisory.** If the holder of a shared resource disappears, waiters are told but nobody is granted it automatically.
- **Approval is a GitHub review by that person.** A review proves which credential was used, not that a person acted, so branch protection is the real boundary.

Signal ranking, consent table and the walk-through of the ten-issue scenario: [collaboration research](research/06-collaboration.md).

## Console

The home page is an inbox of things that need you. The project page is a board with one row per issue: who is on it, and whether they are talking. "Overlap, not talking" sorts first. A timeline appears inside a thread. There is no force-directed graph: it cannot show a missing conversation, which is the thing worth seeing.

Administration covers projects and repositories, members and invites, devices, API keys, the audit log, policy and relay health. Metrics are kept per person, or only as sums of groups, as an owner chooses; never text, and each person sees everything recorded about them (D45).

Pages, wireframes, setup sequence and metric definitions: [console research](research/05-console.md). The UI kit and client shell come from omp-cloud; its single-owner session layer does not.

## What this does not protect against

- A person who approves a harmful call.
- A stolen or misled machine of yours that has your other agents do whatever omp lets them do there, unasked (D53).
- A conversation that read private text elsewhere and passes it on in a message (D53). A profile per relay keeps them apart.
- Malware, or another omp extension, on an enrolled machine.
- A relay operator reading messages, until sealed projects exist.
- Injection that arrives by other routes: issue text, repository files, a teammate's branch.
- Sessions that do not run the plugin.
