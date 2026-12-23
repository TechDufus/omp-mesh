# Isolation between relays

Status: **decided** (D26 to D42 in [`decisions.md`](decisions.md)), changed by D53: between your own machines nothing asks before a message leaves, so what a conversation read elsewhere can leave with it. The wall against that is [a profile per relay](#the-wall-a-profile-per-relay). [Probed](../spikes/native-refs/README.md) on omp 19.8.9.

What follows is about [probed](../spikes/native-refs/README.md) on omp 19.8.9.

## The problem

One laptop holds work repositories, personal repositories and perhaps a client's. Each group may have its own relay. Nothing from one group may reach another group's relay: no messages, no presence, not even the names of its repositories.

The connection is the easy part. The hard part is the conversation: a session that has read work code and then answers a question on a personal relay has leaked, even if every socket was separate.

## Two levels

| Level | What it is | Strength |
|---|---|---|
| Relay | A group of people: a company, a team, yourself | The wall. Everything below about holds and `/new` is about relays |
| Project | A named space inside a relay that separates endpoints: its agents, threads and presence | Organizational. A session can change project within its relay at any time, without `/new` |

One relay serves many projects. A repository only suggests which project a session starts in. Forks, mirrors and several repositories can all lead to the same project, and reading another repository of the same relay is normal work.

## Rules

```mermaid
flowchart TD
  S[Conversation starts in a repository] --> P{Does it have a parent conversation?}
  P -- yes --> I[Inherit relay and hold. Parent unreadable: no mesh]
  P -- no --> M{Do the git remotes match approved repositories?}
  M -- none --> N[No mesh, for the life of the conversation]
  M -- one relay --> C[Connect to that relay, in the suggested project]
  M -- several relays --> Q[Ask once, remember for this checkout; stay disconnected until answered]
  C --> X{Reads something that is not this relay's?}
  X -- yes --> H[Held: others see no branch or issue, nothing is counted]
```

1. **Each relay is a separate world.** It has its own address, sign-in, device key and folder on disk. Relays never talk to each other, and none is told that the others exist.
2. **One conversation, one relay, for its whole life.** "No relay" counts and is just as permanent. The binding is saved with the conversation, restored on resume, and inherited by every child: fork, branch, handoff. Changing relay needs `/new`.
3. **You accept owners once, when you join.** The join prompt names them: "This relay covers github.com/acme. Join?" Every repository the relay lists under them then works without a question, later ones included. A new owner asks once. A repository that two relays claim always asks. The answers live on your machine, and there is no hint file in repositories.
4. **Every remote must fit.** A checkout connects by itself when all its remotes are repositories of the relay or verified public, which covers public forks. A private fork, yours or a client's, asks once per checkout.
5. **Matching is local.** The relay receives a project id, never a remote that did not match. A binding names the relay by its key, not its address.
6. **Addresses need no relay name.** A session sees only its own relay's people.
7. **The session shows its relay and project** in the status line, and the agent is told both.

### Held conversations

A conversation is held once it has read from a private git repository that does not belong to its relay, including one bound to nothing: the most sensitive repository may be a client's with no relay at all.

Two cases never hold, so that prompts stay rare: repositories the relay lists, and committed files of verified public ones. What counts as public, and which omp URLs hold, is in [phase 1](phase-1.md#which-conversations-connect).

- Other people no longer see its branch or issue, which are free text an agent can choose, and nothing of it is counted.
- It sends, answers and acts on messages like any other conversation (D53). Its text can therefore reach the relay and your other machines, though a secret is still refused.
- A read by a subagent holds the main conversation, because the result returns there.
- Reading a held conversation's transcript holds the reader.
- Binding and hold are kept in the conversation and in a local index by session id. A branch can lose the first but names its parent, which the second resolves.
- The hold is saved and inherited exactly like the binding. Only a `/new` that carries nothing over clears it.

### Changing conversation

omp's agent registry belongs to the process and survives `/new` and session switches ([probe 8](../spikes/native-refs/README.md)). On every new, resume, fork, branch or switch, before connecting anything, the plugin closes the old connection, unregisters that relay's agents, erases their stand-in history, and leaves undelivered messages addressed to the old conversation.

## Leaks that separate sockets do not stop

| Path | Handling | State |
|---|---|---|
| Reading a repository of another group | A `tool_call` hook marks the conversation: exact paths for file tools, a scan of the text for `bash` and `eval`. **Its messages still go out** (D53) | Hides branch, issue and numbers only, and a path built at run time escapes the scan: this catches mistakes, not intent |
| omp's local mesh, by pid | Sessions talk only to sessions with the same relay; unbound only to unbound. Each sender's plugin blocks its own writes | Works for `write` and plain redirects; a pid computed in a shell escapes. Sessions without the plugin are not covered, and inbound local messages cannot be intercepted |
| `session://` and `history://` | Same as reading a foreign repository | `session://<id>` opens any project's transcript, also through a shell |
| omp memory | Off, or scoped per project by path. Any other setting starts the conversation held | Off by default. Mnemopi's default keeps projects apart (probed). By source: Hindsight shares a bank or matches by folder name; the others go by path |
| Folders without git | No mesh, unless bound explicitly by path | |

The handling above is a seatbelt against accidents, and for messages there is none. The wall is the next section.

## The wall: a profile per relay

omp's own `--profile` gives a group its own sessions, memory, settings and sign-ins. Together with its own `OMP_DAEMON_DIR` it closes the omp paths in the table (local messages, transcripts, memory) without reading any text. It does not stop a session from reading another group's files:

| Setup | Transcripts and memory | Local messages |
|---|---|---|
| Same profile | can cross | cross |
| Profile per relay, shared daemon directory (omp's default) | separate | **cross** |
| Profile and daemon directory per relay | separate | separate |

A relay can be pinned to such a pair in its local settings (D35). The plugin then refuses to connect from any other profile or daemon directory. Files on disk stay readable by any process running as you, so a conversation can still read and pass on another group's files; only a separate operating system user or machine closes that.
