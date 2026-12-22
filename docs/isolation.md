# Isolation between relays

Status: **proposed**. The owner wants to think this through before it is built. Settled: one person can use several relays, and an agent must know which project goes through which one.

## The problem

One laptop holds work repositories, personal repositories and perhaps a client's. Each group may have its own relay. Nothing from one group may reach another group's relay: no messages, no presence, not even the names of its repositories.

The connection is the easy part. The hard part is the conversation: a session that has read work code and then answers a question on a personal relay has leaked, even if every socket was separate.

## Proposal

```mermaid
flowchart TD
  S[Session starts in a repository] --> M{Do its git remotes match a local binding?}
  M -- none --> N[No mesh. Nothing is published]
  M -- one relay --> C[Connect to that relay only]
  M -- several relays --> Q[Ask the human; stay disconnected until answered]
  C --> X{Session moves to, or reads from, a repository bound elsewhere?}
  X -- moves --> D[Disconnect. A new session is needed to join the other relay]
  X -- reads --> H[Mixed session: automatic answers stop, sends ask first]
```

1. **Each relay is a separate world.** It has its own address, sign-in, device key and folder on disk. Relays never talk to each other, and none is told that the others exist.
2. **Bindings live on your machine and only you create them.** A binding says "repositories matching `github.com/acme/*` use relay `work`, project `web-app`". A relay may suggest one when you enroll, and a repository may carry a hint file, but neither takes effect until you approve it. Otherwise a relay, or anyone who can commit, could claim your repositories.
3. **No match means no mesh.** An unbound repository opens no connection.
4. **One conversation, one relay, for its whole life.** The binding belongs to the conversation, not the folder, because the conversation remembers what it has read. Resuming restores it. Changing relay needs `/new`.
5. **Addresses need no relay name.** A session sees only its own relay's people, so `agent://bob@api` is never ambiguous.
6. **The session shows its relay and project** in the status line, and the agent is told both.

## Leaks that separate sockets do not stop

| Path | Proposed handling | State |
|---|---|---|
| Reading another group's repository from this session | A `tool_call` hook sees the path and marks the session mixed | Shell commands can hide the path, so this catches mistakes, not intent |
| omp's local mesh: a work session messaging a personal session by pid | Block writes to local sessions bound to a different relay | Inbound local messages cannot be intercepted by a plugin today; needs an upstream event |
| Reading other sessions through `session://` or `history://` | Treat like reading another repository | To be probed |
| omp memory shared between projects | Confirm its scope, or turn it off in bound sessions | To be probed |
| Forks, with remotes that match two relays | Ask, never guess | Proposed |
| Folders without git | Only an explicit binding by path | Proposed |

For a hard wall, use separate operating system users or machines. The plugin protects against accidents, not against a determined process running as you.

## Questions for the owner

1. Is "one conversation, one relay" acceptable, or do you need a session that works across two groups?
2. When a session reads a repository bound to another relay, should it only stop automatic answers, or disconnect?
3. Should local sessions on different relays still be able to message each other, as they can today?
4. Should each relay's project list decide which repositories belong to it, with you approving, or do you want to write the bindings by hand?
