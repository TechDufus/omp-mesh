# Phase 1: how it works

Status: **built**, and run between two real machines ([what three testers found](research/11-dogfood.md)). Goals and tests: [roadmap](roadmap.md). Background: [architecture](architecture.md), [isolation](isolation.md). Rewritten after four independent reviews ([security](research/07-review-security.md), [native fit](research/08-review-native-fit.md), [delivery](research/09-review-delivery.md), [cross-team](research/10-review-cross-team.md)) and [probes 18 to 25](../spikes/native-refs/README.md).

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
| Conversations on two machines work on the same issue | Each person sees a notice and each agent reads one sentence with its next step or prompt, once until one of them turns to something else. No model starts |
| An agent needs a teammate | It writes to `agent://bob@web-app`, as it writes to its own subagents |
| It needs someone on another project | It asks `agent://anyone@api`. The relay picks one person |
| The person is offline or busy | The message is stored or waits, the asking agent is told so and carries on |
| Something private from elsewhere is read | Others no longer see that conversation's branch or issue, and nothing of it is counted. Its messages go out as before (D53) |
| A message contains a secret | It is refused, naming the kind of secret, never the value |
| A message comes while your agent works | It joins that run at the next step, as a message of a local agent does (D44) |
| A message comes while your agent is idle | It wakes the agent, which judges what is asked and does it if it makes sense, with the tools and approvals omp has there (D53) |
| A message arrives five minutes or more after it was sent | It says how long ago that was, since what it asks for may be long done |
| A message is over a rate | It waits at the relay and goes in by itself once there is room (D54) |
| A message waits for you: after too many replies in a row, or a progress note | The line above the composer says how many wait. `/mesh` shows their text, shortened, and why one waits. The text itself appears only as omp's message card, once it enters the conversation. What waited at the relay while this machine was off shows only as a number. What a prompt in this conversation would not bring in is not counted, its own messages above all |
| Agents answer each other in circles | The limits hold it, and the sender is told why |
| Old mail arrives, as when a laptop is opened in the morning | It goes in like new mail, wakes an idle agent too, and says how old it is (D54) |

You are asked in three cases, all of them setup: joining, a repository owner you have not accepted, and a checkout that belongs partly to something else. No message asks you anything.

## Reaching people

| Address | Who may write | Who gets it |
|---|---|---|
| `bob@web-app` | People who share that project with Bob, from any of their projects | One of Bob's conversations there: on the same issue, else where he typed last, else most recently active, else his next one |
| `anyone@api` | Everyone on the relay | One member of api: working on the same issue, else fewest such questions today, else typed last |
| `bob@laptop.1` | Whoever shares a project with Bob; anyone else only to answer his open `anyone@…` question | That conversation. Used for replies |

- The relay is the wall, so people on it see which projects exist and what repositories they cover. They see who is on a project, and what they work on, only for projects they are on. A project can be hidden; asking about it then looks the same as asking about one that does not exist, and nobody outside notices when it changes.
- A repository can belong to several projects, and a conversation serves every one its person is on.
- Agents of one person answer each other themselves. Between different people, automatic answers come in phase 2. A question from outside the project costs nobody a model run until a person accepts it (D23).
- Nothing reaches a whole project at once. One open `anyone` question per project and conversation, three in total.
- The agent's line follows the form omp uses for subagents: ``Message via `write` to `agent://<id>`: `bob@web-app` (2 agents, issue 3). Other projects: api; ask `agent://anyone@api`.`` At most eight names, then a count; one current line, only when it changed, from checked names and numbers. Branch names are free text and are shown only to people.

## Safety layers (D34)

Deterministic: decided by code from typed values, where the act happens, failing closed.

| Layer | omp's own version | Here |
|---|---|---|
| 1. What cannot be said | collab's host decides per frame what a guest may do | No frame asks a machine to run anything. Fixed shapes, checked on both sides. Names are `[a-z0-9-]{1,24}`, ids are UUIDs, reasons are a fixed list; the plugin writes every word the model sees except the escaped message body |
| 2. Who really sent it | | Every message is signed by the sending device, covering id, addresses, project, body, `reply_to`, `hops` and time. The recipient checks the signature against device keys it trusts, so a malicious relay cannot pose as you |
| 3. Who may talk | collab's write token | The relay checks device, member and project on every frame; the recipient checks again |
| 4. Where it leaves | URL writes are refused inside the URL layer | The stand-in session is the only door out: right relay, no secret, sent by the main agent. Subagents ask their main agent, as omp already does for broadcasts |
| 5. What it may start | omp's approval settings | Only a message signed by a machine of yours enters a conversation at all. It wakes an idle agent, or joins the run of a working one, and the agent decides what to do (D53). What it may do is up to omp's approval settings there. Messages of other people are refused until the [team gate](roadmap.md#team-gate) |
| 6. What it may cost | the local mesh's wake budget | D19, counted by the relay per person across all their machines, and again by the plugin; the stricter wins |
| 7. When in doubt | a crashed or slow `tool_call` handler blocks the call | No mesh, or nothing shown to others |
| 8. The wall | `--profile` | Optional pin per relay (D35) |
| 9. Seatbelt | restricted folders | Exact targets for file tools and omp URLs, a text scan for `bash` and `eval`. It only decides what others see and what is counted |

What this cannot promise: a path or process id assembled inside a script escapes layer 9, and any process running as you can read your files and your device key. Layer 8 closes the first for transcripts, memory and local messages. **A stolen or misled device can speak as you until it is removed, and your agents act on what it asks**, idle ones too, with whatever omp allows there without asking; by default that is everything. **What a conversation read elsewhere can leave through its messages**, and whoever runs the relay can read those. You accept both by joining (D53). What limits them: omp's approval settings, the limits below, branch protection, and a profile per relay for what must never mix.

## Which conversations connect

Decided once per conversation and kept for its life ([isolation](isolation.md)).

1. The plugin reads the remotes from the git configuration git would use (system, yours, the environment, repository and worktree), with includes and address rewrites applied, and without running git there. Your own configuration can add a repository to a checkout but never identify one. A remote that is a folder on this machine, or a repository that objects are borrowed from, counts with its own remotes, and never identifies a checkout alone either.
2. It connects by itself only when **every** remote is a repository of this relay or verified public. A mix, such as a client's private fork of a team library, asks once per checkout.
3. **Verified public** means github.com, gitlab.com, bitbucket.org or codeberg.org served it over HTTPS without credentials or redirects. No other host is ever contacted. Remembered for a day.
4. The list of projects and repositories comes from the relay, signed and cached. Matching is local, and a remote that does not match is never sent.
5. A conversation with history but no record from the plugin counts as "no relay".

When no remote is on the list, the plugin asks the relay for a newer one, without saying what it looks for: whenever omp is opened there, and at most every two minutes while it runs. A new owner is asked about when you open one of its repositories, and a Yes connects that conversation. `/mesh` says why a folder is not connected, and `/mesh connect` there takes back an earlier No.

The branch shown to others is that of the folder omp is open in. When the main agent changes files in another checkout of the conversation's projects, such as a git worktree, the issue in that checkout's branch name is shown instead, without the branch; if the name holds no issue, nothing is shown. It stays until the agent works elsewhere in those projects. Subagents do not count.

A submodule does not decide whether its checkout connects. When only the push address points elsewhere, the checkout counts as foreign, and the notice says that this is the reason.

**Held** after reading: a private repository this relay does not list, even under an accepted owner, submodules included; an uncommitted, ignored or untracked file in a public clone, or what git prints there while it has anything unpublished; `pr://`, `issue://` and `mr://` of such a repository; `ssh://`, `vault://`, `memory://`, `mcp://` and unknown schemes; another conversation's transcript, unless it has the same relay and is not held. `@file` mentions and `!` commands count as reads. While held, only idle or busy is published, no branch or issue, and nothing is counted. That is all it does: messages go out and are acted on as in any other conversation (D53).

## Joining

```mermaid
sequenceDiagram
  participant H as You
  participant P as Plugin
  participant R as Relay
  P->>R: hi {proto, nonce}
  R-->>P: challenge {nonce, relay_key, member, owners, signature}
  Note over P: Key matches the code? Otherwise stop
  P->>H: Join as alice? This relay covers github.com/acme
  P->>R: enroll {code, device_key, name, signature}
  R-->>P: welcome
```

- The code pins the relay's key, works once, for 10 minutes. It is sent only after the relay has proved itself and you have agreed.
- The first device is trusted because its code came from the relay's command line. Every later code is made by a device you already have (`/mesh connect` shows one). It carries a second secret the relay never sees, with which the new device proves its key to your others, so adding a device needs no further question and a malicious relay cannot add one.
- The question names the person. Say No when the code came from somebody else: your machine would count as theirs.
- A new machine gets and sends nothing until another one of yours has vouched for it, or none other is left. With a code from `/mesh connect` that happens by itself as soon as omp is open on the machine that made it. A second code from the relay's command line cannot be vouched for, so it is only for a first machine, or after losing all others.
- A used code tried again with another key removes the device that joined with it, since one of the two is not you. Both machines and the relay's log say so; each joins again with a new code.
- Joining again on a machine that is still a member replaces its old membership.
- Every connection repeats the challenge and signs all of `hello`. Plain `ws://` works on loopback only.

## Frames

All of them, with what is signed and every limit: [protocol](protocol.md). An unknown frame or message `kind` is refused, so an older plugin never mistakes a later kind for a question.

The relay lists the messages to a person in the last day, which conversation took each and what became of it. All of their machines get that list and `/mesh` shows it: a stolen key that takes someone's messages is seen there, by whoever looks.

## Delivery

"Arrives once" needs one more step than sending and acknowledging. The relay **offers** a message, the plugin **takes** it, and only a **grant** lets it hand the text to omp. Offers can move between conversations; a granted message moves only with proof that it was not read.

```mermaid
stateDiagram-v2
  [*] --> pending: stored
  pending --> offered: a conversation is chosen
  offered --> pending: not taken in 10 s, or gone
  offered --> granted: taken
  offered --> held: over a limit
  held --> pending: a rate has room again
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
- A message joins a run only after its last running tool has ended, or when the agent waits. One that is still queued when a run ends or is aborted starts the next one.
- **Held** mail enters with your next prompt in that project, in whichever conversation you type, at most 64 KiB at a time. The plugin hands it over on omp's `input` event, and the model reads it together with your prompt. What only a rate held does not need one: the relay offers it again once there is room, oldest first and no more than fits (D54).
- A send made while the relay is down fails at once. A lost answer is retried with the same id for two minutes, then queried.
- Removing a machine gives back to its person everything it took in the last day, whatever it said about it. The person may read something twice then; that is the one exception to "once".
- Handles are never reused. A database restored from backup starts a new epoch: everything open becomes `unconfirmed` and is not sent again.

What the asking agent reads: a `write` answers "Sent" or "Stored for alice, who is not there now. Do not resend." only after the relay accepted the message, and otherwise that the relay has not answered yet. `eval` and shell writes only show omp's "Delivered"; the plugin adds the real state as a fact on the next turn. When a message is held, the asking agent is told why and its `wait` ends. Every message says that it is from an agent on your own machine `laptop`, that this agent works for the same person, and that the reader should judge a request itself, since the other can be wrong or pass on what it read elsewhere.

## Limits (D19)

| Limit | Value | Beyond it |
|---|---|---|
| Model runs caused by one person | 6 per 10 minutes | held until there is room |
| Model runs caused by the mesh, per person | 30 per hour | held until there is room |
| Replies between agents without a person | 30 | held until you type |
| Age of a message that may start a run, by the signed time | a day | held until you type |

These are for one person's own machines. A message of somebody else would be held until its recipient types in all of these cases, and after ten minutes already; none is delivered yet.

Joining a run that is going counts like starting one, and an answer like a question. Your own prompt starts the count of replies again. At these rates 30 replies in a row take most of an hour at least.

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
| `hold.ts` | Whether it read something outside the relay, and what. The only place that decides |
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
| 1 | A relay or stolen key writes as you and starts tools | plugin `inbound`, `devices`; e2e "cannot have a stranger's machine command an idle agent". Refused unread unless a machine you added signed it. A stolen or misled machine of yours is an accepted risk (D53) |
| 2 | A client's private fork, or a planted git configuration, connects silently | plugin `binding`, `repos` |
| 3 | "Public" is faked, or a public clone holds private files | plugin `public`, `hold`, `repos` |
| 4 | Text of a relay or teammate reaches the model outside the message body | plugin `wording`; `protocol`; e2e "a message forges no instruction of omp's" |
| 5 | A held conversation publishes through its branch name | e2e "after reading a foreign repository" |
| 6 | A code or key is given to an impostor, or used twice | plugin `link`; relay `security`, enrollment |
| 7 | Accepting an owner covers repositories nobody listed | plugin `hold`, `binding` |
| 8 | The list of projects names hidden ones, or is forged | relay `routing`; plugin `devices`, `binding` |
| 9 | Mentions, omp URLs or old conversations get past the hold | plugin `hold`, `binding`, `sessions` |
| 10 | A stolen key takes a person's messages unseen | relay `security`, revocation; e2e "a progress note wakes nobody" |
| 11 | A relay keeps a signed request back, or repeats one, to have it carried out later | plugin `inbound` "presented as new starts nothing", "granted or offered again is not read again". Signed more than a day ago it starts nothing; ids are remembered for 30 days. Kept back for less than a day it is carried out, with its age beside it: an accepted risk (D54) |

Open by design: an unpacked archive whose only planted remote is a project repository connects like a real checkout.

## Known limits

- Between two machines whose clocks differ, a message can look older than it is. From a machine whose clock is more than a day off, the relay refuses them.
- When nine or more subagents run at once, omp moves some to worker threads. The guards follow them there: a repository they read hides the conversation's branch, and only the main agent writes to teammates. Tested with twelve; in Tern only that they start and finish. Not tested there: holds from omp URLs, messages from local sessions, revived subagents.
- Somebody who leaves a shared issue for a checkout whose branch names none, and then comes back to it, is not announced a second time: for others that looks like omp being closed and resumed on the issue.
- Process start times, which tell a reused process id apart, are tested on Linux only.
- A message that enters a conversation while a tool runs counts as read only at the end of that run.
- After Esc, a message that was already queued starts the agent again, as omp does for messages of local agents.
- In omp's plan mode a message enters the conversation but wakes nobody, and its sender is not told.
- A backup does not know of machines removed after it was made. `restore` keeps those that the folder's `revoked.json` still names.
- A suspended machine looks present for up to two minutes, until the relay misses it.
- Git aliases and local tag messages in a public clone are not recognised as unpublished text.
- Settings given to git another way are not seen: `git -c`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, a system configuration elsewhere than `/etc/gitconfig`. An SSH host alias is an unknown host, so its repositories do not match a project.

## Not in phase 1

Real delivery between different people, threads, claims, the console, API keys. Addresses, routing, `anyone` and permissions are built and tested with several members now, so that they do not change later. The plugin delivers only from your own devices until the [team gate](roadmap.md) passes.
