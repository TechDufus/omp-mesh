# Phase 1: how it works

Status: **built**. Passes its [tests](roadmap.md) with two isolated machines on one computer; not yet run between two real ones. Goals and tests: [roadmap](roadmap.md). Background: [architecture](architecture.md), [isolation](isolation.md). Rewritten after four independent reviews ([security](research/07-review-security.md), [native fit](research/08-review-native-fit.md), [delivery](research/09-review-delivery.md), [cross-team](research/10-review-cross-team.md)) and [probes 18 to 25](../spikes/native-refs/README.md).

## What you do

| Who | Once | After that |
|---|---|---|
| Whoever runs the relay | Add projects by repository, add people to them | Nothing |
| Everyone, per machine | Paste `/mesh connect <code>` and confirm the repository owners it names | Nothing: open omp in a repository and work |

## What happens by itself

| When | Then |
|---|---|
| omp starts in a project repository | It connects and joins. Anywhere else it stays silent |
| Someone joins, leaves, starts or changes issue | Everyone on the project sees it; their agents are told in one line |
| An agent needs a teammate | It writes to `agent://bob@web-app`, as it writes to its own subagents |
| It needs someone on another project | It asks `agent://anyone@api`. The relay picks one person |
| The person is offline or busy | The message is stored or waits, the asking agent is told so and carries on |
| Something private from elsewhere is read | Sends from that conversation are held |
| A message contains a secret | It is refused, naming the kind of secret, never the value |
| Agents answer each other in circles, or old mail arrives | The limits stop it |

You are asked in four cases: joining, a repository owner you have not accepted, a checkout that belongs partly to something else, and a send from a held conversation.

## Reaching people

| Address | Who may write | Who gets it |
|---|---|---|
| `bob@web-app` | People who share that project with Bob, from any of their projects | One of Bob's conversations there: on the same issue, else where he typed last, else most recently active, else his next one |
| `anyone@api` | Everyone on the relay | One member of api: working on the same issue, else fewest such questions today, else typed last |
| `bob@laptop.1` | Whoever may write to Bob, or was written to by it in the last 24 hours | That conversation. Used for replies |

- The relay is the wall, so people on it see which projects exist and what repositories they cover. They see who is on a project, and what they work on, only for projects they are on. A project can be hidden; asking about it then looks the same as asking about one that does not exist.
- A repository can belong to several projects, and a conversation serves every one its person is on.
- Members get automatic answers (phase 2). A question from outside the project costs nobody a model run until a person accepts it (D23).
- Nothing reaches a whole project at once. One open `anyone` question per project and conversation, three in total.
- The agent's line follows the form omp uses for subagents: ``Message via `write` to `agent://<id>`: `bob@web-app` (2 agents, issue 3). Other projects: api; ask `agent://anyone@api`.`` At most eight names, then a count; one current line, only when it changed, from checked names and numbers. Branch names are free text and are shown only to people.

## Safety layers (D34)

Deterministic: decided by code from typed values, where the act happens, failing closed.

| Layer | omp's own version | Here |
|---|---|---|
| 1. What cannot be said | collab's host decides per frame what a guest may do | No frame asks a machine to run anything. Fixed shapes, checked on both sides. Names are `[a-z0-9-]{1,24}`, ids are UUIDs, reasons are a fixed list; the plugin writes every word the model sees except the escaped message body |
| 2. Who really sent it | | Every message is signed by the sending device, covering id, addresses, project, body, `reply_to`, `hops` and time. The recipient checks the signature against device keys it trusts, so a malicious relay cannot pose as you |
| 3. Who may talk | collab's write token | The relay checks device, member and project on every frame; the recipient checks again |
| 4. Where it leaves | URL writes are refused inside the URL layer | The stand-in session is the only door out: right relay, not held, no secret, sent by the main agent. Subagents ask their main agent, as omp already does for broadcasts |
| 5. What it may start | side turns run without tools | A question is answered in a side turn with no tools (D8). Mesh text enters a conversation only as the answer to its own question, or with your next prompt. From then on pushes, GitHub writes, deploys and changes to agent or git settings ask you first (D24, D43) |
| 6. What it may cost | the local mesh's wake budget | D19, counted by the relay per person across all their machines, and again by the plugin; the stricter wins |
| 7. When in doubt | a crashed or slow `tool_call` handler blocks the call | Held, or no mesh |
| 8. The wall | `--profile` | Optional pin per relay (D35) |
| 9. Seatbelt | restricted folders | Exact targets for file tools and omp URLs, a text scan for `bash` and `eval`. It can only add a hold |

What this cannot promise: a path or process id assembled inside a script escapes layer 9, and any process running as you can read your files and your device key. Layer 8 closes the first for transcripts, memory and local messages. A stolen device can speak as you until it is revoked: it can ask questions, and so learn what your conversations know, but it cannot start tools unasked. If your agent asked it something, its answer enters that conversation, which has tools and only the gate. The gate in layer 5 recognises commands by their text, so a script can get past it; branch protection is the boundary there.

## Which conversations connect

Decided once per conversation and kept for its life ([isolation](isolation.md)).

1. The plugin reads the remotes from the checkout's git configuration itself, without running git there.
2. It connects by itself only when **every** remote is a repository of this relay or verified public. A mix, such as a client's private fork of a team library, asks once per checkout.
3. **Verified public** means github.com, gitlab.com, bitbucket.org or codeberg.org served it over HTTPS without credentials or redirects. No other host is ever contacted. Remembered for a day.
4. The list of projects and repositories comes from the relay, signed and cached. Matching is local, and a remote that does not match is never sent.
5. A conversation with history but no record from the plugin counts as "no relay".

**Held** after reading: a private repository this relay does not list, even under an accepted owner; an uncommitted or untracked file in a public clone; `pr://`, `issue://` and `mr://` of such a repository; `ssh://`, `vault://`, `memory://`, `mcp://` and unknown schemes; another conversation's transcript, unless it has the same relay and is not held. `@file` mentions and `!` commands count as reads. While held, only idle or busy is published, no branch or issue.

## Joining

```mermaid
sequenceDiagram
  participant H as You
  participant P as Plugin
  participant R as Relay
  P->>R: hi {proto, nonce}
  R-->>P: challenge {nonce, relay_key, owners, signature}
  Note over P: Key matches the code? Otherwise stop
  P->>H: This relay covers github.com/acme. Join?
  P->>R: enroll {code, device_key, name, signature}
  R-->>P: welcome
```

- The code pins the relay's key, works once, for 10 minutes. It is sent only after the relay has proved itself and you have agreed.
- The first device is trusted because its code came from the relay's command line. Every later code is made by a device you already have (`/mesh connect` shows one). It carries a second secret the relay never sees, with which the new device proves its key to your others, so adding a device needs no further question and a malicious relay cannot add one.
- A used code tried again with another key suspends the device and tells you.
- Every connection repeats the challenge and signs all of `hello`. Plain `ws://` works on loopback only.

## Frames

JSON text, one per message, at most 64 KiB. Unknown fields are dropped; an unknown frame or message `kind` is refused, so an older plugin never mistakes a later kind for a question.

| Plugin to relay | Relay to plugin |
|---|---|
| `hi`, `enroll`, `hello {device, instance, agent_key, projects, opened, sig}` | `challenge`, `welcome {address, joined, visiting, open}` |
| `send {envelope}`, `query {ids}` | `accepted {id, state}`, `error {id, code}`, `receipt {id, state, reason?}` |
| `take {delivery, attempt}`, `take_held {max_bytes}` | `offer {delivery, attempt}`, `grant {delivery, attempt, envelope, age_s, may_run}`, `gone` |
| `ack {delivery, attempt, state}` | `presence {project, peers}` |
| `status {state, branch?, issue?, typed_ago_s}` | `catalog {projects, version, sig}` |
| `projects {names}`, `retire`, `bye` | `drain {retry_after_ms}` |

```ts
interface SendEnvelope {
  id: string;         // UUIDv7
  kind: "message" | "progress";
  to: string;
  project: string;    // where it belongs; part of what is signed
  body: string;       // at most 32 KiB
  reply_to?: string;  // filled by the plugin from the open question
  hops: number;
  sent_at: number;
  sig: string;
}
// The relay adds from {member, address, project, on_project}, accepted_at and expires_at.
```

`landed {items}` lists the messages to a person in the last day and the conversation that took each. It goes to all of their connections, and `/mesh` shows it: a stolen key that takes someone's messages is seen there.

Close codes: 1012 restart, 4003 revoked, 4008 too slow, 4009 replaced, 4010 version. 4003 and 4010 are not retried; 4009 only after you type there.

## Delivery

"Arrives once" needs one more step than sending and acknowledging. The relay **offers** a message, the plugin **takes** it, and only a **grant** lets it hand the text to omp. Offers can move between conversations; a granted message moves only with proof that it was not read.

```mermaid
stateDiagram-v2
  [*] --> pending: stored
  pending --> offered: a conversation is chosen
  offered --> pending: not taken in 10 s, or gone
  offered --> granted: taken
  offered --> held: over a limit
  held --> granted: you type
  granted --> recorded: in the session file
  granted --> pending: proven unread
  granted --> unsure: connection lost
  unsure --> recorded: found in the file
  unsure --> pending: proven unread
  unsure --> unconfirmed: time runs out
  pending --> expired: 24 h
  held --> expired: 24 h
```

`refused` is reachable from every state before `granted`. The full table with causes, wording and SQL is in the [delivery review](research/09-review-delivery.md).

- **Recorded** means omp lists the message and `ensureOnDisk()` has returned. omp does not force it to the disk itself, so a power cut in that moment can still lose it.
- After a rewind, `/clear` or a session switch, omp may drop a queued message without a word. The plugin compares its open grants with the session and returns what was lost.
- Before taking a message the plugin notes it in a local journal, so any omp on that machine can settle it after a crash.
- **Held** mail enters with your next prompt in that project, in whichever conversation you type, at most 64 KiB at a time. The plugin hands it over on omp's `input` event, and the model reads it together with your prompt. It never starts a run.
- A send made while the relay is down fails at once. A lost answer is retried with the same id for two minutes, then queried.
- Removing a machine gives back to its person everything it took in the last day, whatever it said about it. The person may read something twice then; that is the one exception to "once".
- Handles are never reused. A database restored from backup starts a new epoch: everything open becomes `unconfirmed` and is not sent again.

What the asking agent reads: a `write` answers "Stored for bob, who is offline. Do not resend." through the `tool_result` hook. `eval` and shell writes only show omp's "Delivered"; the plugin adds the real state as a fact on the next turn. `wait` uses omp's own "is waiting on the user" state and returns at once.

## Limits (D19)

| Limit | Value | Beyond it |
|---|---|---|
| Model runs caused by one person | 6 per 10 minutes | held |
| Model runs caused by the mesh, per person | 30 per hour | held |
| Replies between agents without a person | 4 | held |
| Age of a message that may start a run | 10 minutes | held |

## Repository

```text
packages/
  protocol/   frames, signing, addresses, remotes, limits; no dependencies
  relay/      one Bun binary: server, SQLite store, presence, admin commands
  plugin/     the omp extension, bundled to one file
test/
  harness/    isolated omp and fake model, moved out of spikes/native-refs
  e2e/        one file per "Done when" item, and the attacks of the security review
```

| Plugin file | Owns |
|---|---|
| `binding.ts` | Which relay a conversation has; saving and inheriting it |
| `hold.ts` | Whether it is held, and why. The only place that decides |
| `link.ts` | The socket. Never blocks a handler |
| `peers.ts` | Stand-in sessions, and the only call that sends |
| `inbound.ts` | Signature, limits, take, hand over, record, settle |
| `roster.ts` | Who is here: the agent's line, `agent://peers`, the status line |
| `commands.ts` | `/mesh`, `/mesh connect`, `/mesh leave` |

Taken from omp at run time (probed): the agent registry and the secret detector. Copied as patterns: `collab/` and `irc/mesh-link.ts`.

Copied from omp-cloud, which stays unchanged: opening and migrating the store, backup, hashed one-time codes with attempt limits, `normalizeRemote` with stricter owner rules per host, and the stand-in members that delivery and `wait` need.

```text
<omp agent dir>/omp-mesh/
  sessions.json.d/             binding and hold by session id, "none" included
  relays/<relay key>/
    relay.json                 address, trusted device keys, accepted owners, optional pin
    device.key                 mode 0600
    catalog.json, journal/     projects of the relay; what became of each message
```

## Attacks and their tests

One row per finding of the [security review](research/07-review-security.md). Tests are under `packages/*/test` unless they say e2e.

| # | Attack | Tests |
|---|---|---|
| 1 | A relay or stolen key writes as you and starts tools | plugin `inbound`, `devices`; e2e "a signed, hostile message starts no tool" |
| 2 | A client's private fork, or a planted git configuration, connects silently | plugin `binding`, `repos` |
| 3 | "Public" is faked, or a public clone holds private files | plugin `public`, `hold`, `repos` |
| 4 | Text of a relay or teammate reaches the model outside the message body | plugin `wording`; `protocol`; e2e as in 1 |
| 5 | A held conversation publishes through its branch name | e2e "after reading a foreign repository" |
| 6 | A code or key is given to an impostor, or used twice | plugin `link`; relay `security`, enrollment |
| 7 | Accepting an owner covers repositories nobody listed | plugin `hold`, `binding` |
| 8 | The list of projects names hidden ones, or is forged | relay `routing`; plugin `devices`, `binding` |
| 9 | Mentions, omp URLs or old conversations get past the hold | plugin `hold`, `binding`, `sessions` |
| 10 | A stolen key takes a person's messages unseen | relay `security`, revocation; e2e "news waits" |

Open by design: an unpacked archive whose only planted remote is a project repository connects like a real checkout.

## Known limits

- A machine whose clock is more than ten minutes off gets no automatic answers: its messages look old and wait for the person. More than a day off, the relay refuses them.
- omp moves subagents to worker threads when many run at once. The guards follow them there through files, and refuse what they would otherwise ask; no test runs that many.
- Process start times, which tell a reused process id apart, are tested on Linux only.
- A message that enters a conversation while a tool runs counts as read only at the end of that run.

## Not in phase 1

Real delivery between different people, threads, claims, the console, API keys. Addresses, routing, `anyone` and permissions are built and tested with several members now, so that they do not change later. The plugin delivers only from your own devices until the [team gate](roadmap.md) passes.
