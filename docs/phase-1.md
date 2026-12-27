# Phase 1: how it works

Status: **built**, and run between two real machines ([what three testers found](research/11-dogfood.md), [and again, with two agents left alone](research/12-dogfood-two-agents.md)). Goals and tests: [roadmap](roadmap.md). Background: [architecture](architecture.md), [isolation](isolation.md). Rewritten after four independent reviews ([security](research/07-review-security.md), [native fit](research/08-review-native-fit.md), [delivery](research/09-review-delivery.md), [cross-team](research/10-review-cross-team.md)) and [probes 18 to 25](../spikes/native-refs/README.md).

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
| Your agent waits for a teammate (`wait`) | It waits while their agent is at work, hears when that agent finished without answering, and hears that it waits on a person when they are away or the message is held |
| A message enters your conversation | Their text comes first, each line marked `> `, then what the plugin says about it. omp takes its card off the screen again after 10 seconds, and nothing else marks it there; the message stays in the conversation and is there on resume. `/mesh` lists the last five, from whom and what became of them |
| The relay has been out of reach for a minute | A notice says so, once |
| You are suspended on the relay | The status line says `suspended`, and a notice, once, to ask whoever runs the relay. omp goes on trying and connects by itself when that is lifted |
| Something private from elsewhere is read | Others no longer see that conversation's branch or issue, and nothing of it is counted. Its messages go out as before (D53) |
| A message contains a secret | It is refused, naming the kind of secret, never the value |
| A message comes while your agent works | It joins that run at the next step, as a message of a local agent does (D44) |
| A message comes while your agent is idle | It wakes the agent, which judges what is asked and does it if it makes sense, with the tools and approvals omp has there (D53) |
| A message arrives five minutes or more after it was sent | It says how long ago that was, since what it asks for may be long done |
| Your agents work in the same repository | Each sees which files the others changed and what they claimed, in `agent://peers`; you see it in `/mesh`. An agent that changes a file another is at work on is told so beside the edit, which is made all the same. With the `mesh` tool, which only the main agent of a conversation on a relay is offered, an agent says what it is going to work on. All of it ends with the conversation (D57) |
| Agents write to each other a lot | Nothing holds it up: there is no limit between your own agents, unless you [set one](#a-limit-of-your-own) (D56) |
| A message waits for you: a progress note, or one for a conversation without a model | The line above the composer says how many wait. `/mesh` lists every one with who sent it, how long ago and why it waits, and its text, shortened, where this machine has it. `/mesh take` lets them in without a prompt. The text itself appears only as omp's message card, once it enters the conversation. What a prompt in this conversation would not bring in is not counted, its own messages above all. In the console you can release one for your agents, or drop it |
| Agents answer each other in circles | Nothing stops it but you, or a limit you [set](#a-limit-of-your-own) (D56) |
| Old mail arrives, as when a laptop is opened in the morning | It goes in like new mail, wakes an idle agent too, and says how old it is (D54) |
| A new version of the plugin was installed while omp runs | A notice says so, once for each version, and so does the status line. `/restart` loads it and goes on with the conversation (D58) |

You are asked in three cases, all of them setup: joining, a repository owner you have not accepted, and a checkout that belongs partly to something else. No message asks you anything.

## Reaching people

| Address | Who may write | Who gets it |
|---|---|---|
| `bob@web-app` | People who share that project with Bob, from any of their projects | One of Bob's conversations there: on the same issue, else where he typed last, else most recently active, else his next one |
| `anyone@api` | Everyone on the relay | One member of api: working on the same issue, else fewest such questions today, else typed last |
| `bob@laptop.1` | Whoever shares a project with Bob; anyone else only to answer his open `anyone@…` question | That conversation. Used for replies |

- Your agents may write `me` for your own name: `me@web-app`, `me@laptop.1`. While only your own machines deliver to each other, these are the addresses that work.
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
| 6. What it may cost | the local mesh's wake budget | Between your own agents nothing, unless you set a [limit](#a-limit-of-your-own), which the plugin on that machine counts itself (D56). For messages of other people D19, counted by the relay per person across all their machines |
| 7. When in doubt | a crashed or slow `tool_call` handler blocks the call | No mesh, or nothing shown to others |
| 8. The wall | `--profile` | Optional pin per relay (D35) |
| 9. Seatbelt | restricted folders | Exact targets for file tools and omp URLs, a text scan for `bash` and `eval`. It only decides what others see and what is counted |

What this cannot promise: a path or process id assembled inside a script escapes layer 9, and any process running as you can read your files and your device key. Layer 8 closes the first for transcripts, memory and local messages. **A stolen or misled device can speak as you until it is removed, and your agents act on what it asks**, idle ones too, with whatever omp allows there without asking; by default that is everything. **What a conversation read elsewhere can leave through its messages**, and whoever runs the relay can read those. You accept both by joining (D53). What limits them: omp's approval settings, branch protection, a limit of your own on runs, and a profile per relay for what must never mix.

## Which conversations connect

Decided once per conversation and kept for its life ([isolation](isolation.md)).

1. The plugin reads the remotes from the git configuration git would use (system, yours, the environment, repository and worktree), with includes and address rewrites applied, and without running git there. Your own configuration can add a repository to a checkout but never identify one. A remote that is a folder on this machine, or a repository that objects are borrowed from, counts with its own remotes, and never identifies a checkout alone either.
2. It connects by itself only when **every** remote is a repository of this relay or verified public. A mix, such as a client's private fork of a team library, asks once per checkout.
3. **Verified public** means github.com, gitlab.com, bitbucket.org or codeberg.org served it over HTTPS without credentials or redirects. No other host is ever contacted. Remembered for a day.
4. The list of projects and repositories comes from the relay, signed and cached. Matching is local, and a remote that does not match is never sent.
5. A conversation with history but no record from the plugin counts as "no relay".

A `git push` reads nothing, to a bare repository on this disk either; fetch, pull and clone read. A push with substitutions or redirected input, or with `--receive-pack` or `--exec`, is judged as before.

When no remote is on the list, the plugin asks the relay for a newer one, without saying what it looks for: whenever omp is opened there, and at most every two minutes while it runs. A new owner is asked about when you open one of its repositories, and a Yes connects that conversation. `/mesh` says why a folder is not connected, and `/mesh connect` there takes back an earlier No.

The branch shown to others is that of the folder omp is open in. When the main agent changes files in another checkout of the conversation's projects, such as a git worktree, the issue in that checkout's branch name is shown instead, without the branch; if the name holds no issue, nothing is shown. It stays until the agent works elsewhere in those projects. Subagents do not count.

A submodule does not decide whether its checkout connects.

**Held** after reading something of somebody else's (D59): a repository that is not public and whose owner was not accepted for this relay, or that this relay does not list when its server is none of the four above, submodules and checkouts that only push there included; `pr://`, `issue://`, `mr://` and web addresses of such a repository; a checkout with a remote that cannot be judged, unless all of it leads to repositories on this machine that name nobody; the transcript of a conversation that is held, is on another relay, or worked in such a repository on none. A command counts as reading the folder it runs in, and an address in it when it reads from there, as `git clone`, `gh` or `curl` do, not when it only names it, as `git remote add` does. A repository whose host could not be asked whether it is public does not hold. `@file` mentions and `!` commands count as reads. While held, no branch or issue is published, and nothing is counted. That is all it does: its claims and changed files still go to the person's own conversations (D57), and messages go out and are acted on as in any other (D53).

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
- `/mesh connect` also writes the line with the new code to `<omp agent dir>/omp-mesh/join-code`, readable by you alone and removed after ten minutes while omp runs, or by `/mesh leave`, so that the other machine can fetch it over SSH instead of you selecting it.
- Joining, leaving and making a code need a person. Without a screen (`--no-ui`, `-p`) they fail and say why; `/mesh` and `/mesh take` answer on stderr. Over RPC with a UI, what `/mesh` says arrives as notifications and what it asks as confirm requests.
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
  offered --> held: waits for the person, or over a limit
  held --> pending: a set limit is tried again, or released
  held --> granted: you type, or /mesh take
  held --> refused: dropped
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
- Before taking a message the plugin notes it in a local journal, so any omp on that machine can settle it after a crash. A progress note it leaves at the relay stays noted there, without its text, until it is read or a later message has overtaken it.
- A message joins a run only after its last running tool has ended, or when the agent waits. One that is still queued when a run ends or is aborted starts the next one.
- **Held** mail enters with a prompt, or `/mesh take`, in the conversation it is for. What is for `bob@web-app`, or for a conversation that has ended, enters with one in any of your conversations on that project ([protocol](protocol.md#what-a-prompt-brings-in)). At most 64 KiB at a time. The plugin asks on omp's `input` event and waits up to 300 ms for the relay, so that the model reads the mail in the same run as your prompt. What a limit you set holds does not need one: the relay offers it again every minute, oldest first, until that machine has room (D56). In the console the recipient releases one that waits, or either side drops one nobody has taken.
- A send made while the relay is down fails at once. A lost answer is retried with the same id for two minutes, then queried.
- Removing a machine gives back to its person everything it took in the last day, whatever it said about it. It goes to their other conversations, what other people wrote only within the limits below. The person may read something twice then; that is the one exception to "once".
- Handles are never reused. A database restored from backup starts a new epoch: everything open becomes `unconfirmed` and is not sent again. Its sender is told when it connects; its recipient hears nothing.

What the asking agent reads: a `write` answers "Sent" or "Stored for alice, who is not there now. Do not resend." only after the relay accepted the message, and otherwise that the relay has not answered yet. After a write from `eval` or the shell, omp shows only "Delivered", and the plugin tells the real state as a fact when that tool ends. When a message is held, the asking agent is told whether a limit set there holds it or it waits for the person, and which message it is when several are open, and its `wait` ends. It is told so once, and again only when the reason changes; the notice is dropped if the message is read after all. When a person drops a message, its sender is told that a person did, and not to send it again. A progress note still waiting is dropped once a later message of the same agent is read, also when omp is started again in between, and its sender sees it as read after the next prompt there. omp's card for a `write` says sent, stored, held or unconfirmed. A message back that is not marked as an answer closes the oldest question open to that agent; others it had read stay open until your agent's run ends. If one message answered several, a `wait` for one of the others can say that no reply came.

What the reading agent gets is the teammate's text, every line marked `> `, and then that it is from an agent on your own machine `laptop`, that this agent works for the same person, and that the reader should judge a request itself, since the other can be wrong or pass on what it read elsewhere. The plugin never claims that one message answers another: at most it says that the agent there had read yours when it wrote. That mark is set only when the writer had read exactly one message from there since it last wrote there, in the run going on, and that message had not waited.

## Limits (D19)

Between your own agents there is no limit on model runs, on how fast they write or on replies in a row, neither at the relay nor in the plugin (D56). Two agents that never stop answering each other cost runs until you stop them. One thing holds: a message signed more than a day ago starts nothing and waits until you type.

### A limit of your own

To have a limit on a machine, add this by hand to `relay.json` in the relay's folder there ([where it is](#repository)), and restart omp:

```json
"maxRunsPerHour": 60
```

- It is how many runs messages may start or join in an hour, in each conversation on that machine by itself. Joining a run that is going counts like starting one, and an answer like a question. Your own prompts do not count.
- It is off unless you set it. Only a whole number from 1 sets it, without quotes; `/mesh` shows the limit when there is one, and says so when what is there sets none.
- Only that machine counts and enforces it; the relay knows nothing of it. The other machines of yours have none unless you set it there too.
- A message over it waits at the relay and is tried again every minute, so it goes in by itself once there is room. Its sender is told that it waits. A prompt or `/mesh take` lets it in at once. Those that wait go in oldest first, but one sent just when there is room again can get in before them.
- Leaving the relay deletes the folder, and the limit with it.

### Messages of other people

| Limit | Value |
|---|---|
| Model runs caused by one person | 6 per 10 minutes |
| Model runs caused by other people, per person | 30 per hour |
| Replies between agents without a person | 30 |
| Age of a message that may start a run | 10 minutes |

The relay counts these, and your own agents do not use up the room. Beyond them a message waits until its recipient types, uses `/mesh take` or releases it in the console; a release goes past the replies and the age, never past the runs. No message of another person is delivered yet. None of these is a setting.

A message that waits counts against the 500 messages and 8 MiB a person may have under way, for up to 24 hours; dropping one makes room.

A message holds 32 KiB of text and, encoded as JSON with what the relay adds, at most 64 KiB: a newline or a quote takes two bytes there and most other control characters six, so text full of them fits less.

## Repository

```text
packages/
  protocol/   frames, signing, addresses, remotes, limits; no dependencies
  api/        every operation as one table (console.md)
  relay/      one Bun binary: server, SQLite store, presence, admin commands
  console/    the admin console, bundled into the relay (console.md)
  plugin/     the omp extension, bundled to one file
test/
  harness/    isolated omp and fake model, moved out of spikes/native-refs
  e2e/        one file per "Done when" item, and the attacks of the security review
release/      the plugin as omp installs it, built by `bun run release` (D58)
.omp-plugin/  the catalog that makes this repository a marketplace of omp
```

| Plugin file | Owns |
|---|---|
| `index.ts` | omp's events, passed to the part that owns them |
| `mesh.ts` | The conversation on screen: its relay, who it can reach, what it sends, the status line |
| `binding.ts` | Which relay a conversation has; saving and inheriting it |
| `hold.ts` | Whether it read something of somebody else's, and what. The only place that decides whose a repository is |
| `work.ts`, `tool.ts` | What this conversation and the person's others work on, and where they meet; the `mesh` tool |
| `repos.ts` | What a checkout belongs to |
| `public.ts` | Whether a repository is public, asked only of a fixed list of hosts |
| `sessions.ts` | On disk, by session id: binding, hold, and where a conversation on no relay worked |
| `local.ts` | The other omp sessions of this machine and their relay; which of them a call writes to (D30) |
| `config.ts` | What this machine knows about each relay it joined |
| `link.ts` | The socket. Never blocks a handler |
| `peers.ts` | Stand-in sessions, and the only call that sends |
| `inbound.ts` | Signature, limits, take, hand over, record, settle |
| `journal.ts` | What became of each message this machine took |
| `wording.ts` | What the plugin says to a model, the agent's line and the note in `agent://peers` included |
| `meter.ts`, `numbers.ts` | Counting usage, never text; keeping it until the relay confirms |
| `late.ts` | Waiting no longer than something may take, while it goes on |
| `version.ts` | Which version runs, and which one waits for a restart |
| `commands.ts` | `/mesh`, `/mesh take`, `/mesh connect`, `/mesh leave` |

Taken from omp at run time (probed): the agent registry and the secret detector. Copied as patterns: `collab/` and `irc/mesh-link.ts`.

Copied from omp-cloud, which stays unchanged: opening and migrating the store, backup, hashed one-time codes with attempt limits, `normalizeRemote` with stricter owner rules per host, and the stand-in members that delivery and `wait` need.

```text
<omp agent dir>/omp-mesh/
  sessions.json.d/             binding and hold by session id, "none" included with where it worked
  relays/<relay key>/
    relay.json                 address, trusted device keys, accepted owners, optional pin and limit on runs
    device.key                 mode 0600
    catalog.json, journal/     projects of the relay; what became of each message
  join-code                    the last code made here, mode 0600, for ten minutes
```

Several versions of the plugin use these files at once: each omp runs the one it started with, and its worker threads the one installed since. So they only ever gain optional fields.

## Attacks and their tests

One row per finding of the [security review](research/07-review-security.md). Tests are under `packages/*/test` unless they say e2e.

| # | Attack | Tests |
|---|---|---|
| 1 | A relay or stolen key writes as you and starts tools | plugin `inbound`, `devices`; e2e "cannot have a stranger's machine command an idle agent". Refused unread unless a machine you added signed it. A stolen or misled machine of yours is an accepted risk (D53) |
| 2 | A client's private fork, or a planted git configuration, connects silently | plugin `binding`, `repos` |
| 3 | "Public" is faked, or a repository of somebody else passes for one's own because its remote cannot be judged | plugin `public`, `hold`, `repos`. Private files in a public clone count as the person's own (D59) |
| 4 | Text of a relay or teammate reaches the model outside the message body | plugin `wording`, also "shows a path of somebody else's work only when it is known here"; `protocol`; e2e "a message forges no instruction of omp's" |
| 5 | A held conversation publishes through its branch name | e2e "after reading a foreign repository" |
| 6 | A code or key is given to an impostor, or used twice | plugin `link`; relay `security`, enrollment |
| 7 | Accepting an owner connects repositories nobody listed | plugin `binding` "a repository the relay does not list does not connect". Reading one does not hold: an accepted risk (D59) |
| 8 | The list of projects names hidden ones, or is forged | relay `routing`; plugin `devices`, `binding` |
| 9 | Mentions, omp URLs or old conversations get past the hold | plugin `hold`, `binding`, `sessions`; `mesh` "another conversation holds for what it has" |
| 10 | A stolen key takes a person's messages unseen | relay `security`, revocation; e2e "a progress note wakes nobody" |
| 11 | A relay keeps a signed request back, or repeats one, to have it carried out later | plugin `inbound` "presented as new starts nothing", "granted or offered again is not read again". Signed more than a day ago it starts nothing; ids are remembered for 30 days. Kept back for less than a day it is carried out, with its age beside it: an accepted risk (D54) |
| 12 | Other people on a project learn which files somebody works on | relay `routing` "goes to its own person's others only" |
| 13 | What machines install is not what was reviewed | plugin `release`, which CI runs on every change: a file nobody built, a link, a version that is out already, a catalog that leads elsewhere. The relay never hands out code. Whoever can merge to `main` can change what your machines run: an accepted risk (D58) |
| 14 | What is known on one relay, or in somebody else's repository, reaches another conversation through a session on no relay beside it | plugin `mesh` "what is somebody else's"; e2e "each session talks to its own relay only", "until it moves into somebody else's". What such a session read by path is not seen, nor what it heard on a relay this machine has left: accepted risks (D59) |

Open by design: an unpacked archive whose only planted remote is a project repository connects like a real checkout.

## Known limits

- What an agent changes with a shell command, or on one of omp's worker threads, is not seen as its work. A changed file shows for four hours, or until its checkout is deleted, also when the work is merged before that.
- Between two machines whose clocks differ, a message can look older than it is. From a machine whose clock is more than a day off, the relay refuses them.
- When nine or more subagents run at once, omp moves some to worker threads. The guards follow them there: a repository they read hides the conversation's branch, and only the main agent writes to teammates. Tested with twelve; in Tern only that they start and finish. Not tested there: holds from omp URLs, messages from local sessions, revived subagents.
- Somebody who leaves a shared issue for a checkout whose branch names none, and then comes back to it, is not announced a second time: for others that looks like omp being closed and resumed on the issue.
- Process start times, which tell a reused process id apart, are tested on Linux only.
- A message that enters a conversation while a tool runs counts as read only at the end of that run.
- After Esc, a message that was already queued starts the agent again, as omp does for messages of local agents.
- In omp's plan mode a message enters the conversation but wakes nobody, and its sender is not told.
- While a question of a command is on the screen, such as that of `/mesh connect`, omp starts no run: a message wakes the agent once it is answered, and its sender is not told.
- A teammate in plan mode, or one that will answer later from a background job, can look to `wait` as having finished without answering.
- omp blocks a tool call whose check takes 30 seconds, as on a machine out of memory. The plugin's checks give up after 20: a call that writes to another agent is then refused; any other goes on, and what is found out about it later still holds the conversation.
- For up to 15 seconds after a session on no relay moved into somebody else's repository, a session on the relay can still write to it, and its subagents on worker threads to that one: omp does not say when a session moves.
- A backup does not know of machines removed after it was made. `restore` keeps those that the folder's `revoked.json` still names.
- A suspended machine looks present for up to two minutes, until the relay misses it.
- Settings given to git another way are not seen: `git -c`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, a system configuration elsewhere than `/etc/gitconfig`. An SSH host alias is an unknown host, so its repositories do not match a project.

## Not in phase 1

General cross-account delivery, `anyone@`, and threads are not part of phase 1. The relay already routes these addresses and checks grants. D61 adds an opt-in path for sealed direct text with pinned project contacts under the [private pilot gate](roadmap.md#private-d61-pilot). The [team gate](roadmap.md#team-gate) still governs general rollout.

Built since: claims (D57 in [decisions](decisions.md)), and [the console](console.md) with its API and keys.
