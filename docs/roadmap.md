# Roadmap

Each phase ends with something that can be shown to work or fail. A phase does not start until the one before it passes.

```mermaid
flowchart LR
  P0[0 Probes] --> P1[1 Two devices, one person]
  P0 --> E[Pilot evidence]
  P1 --> P2[2 Threads and lanes]
  E --> P2
  P2 --> G{Team gate}
  G --> P3[3 Second person]
  P3 --> P4[4 Later]
```

## 0. Probes

Prove on a released omp that a plugin can make a remote agent look native. Results: [`spikes/native-refs`](../spikes/native-refs/README.md).

Done. Two results limit the design:

- Shell and file access inside `eval` raises no `tool_call` of its own, so the gate (D24) and foreign-read detection (D29) see only the cell's source.
- `session://<id>` opens any project's transcript, and a shell redirect reaches any local session by pid (D30).

Read in source but not run: provider-hosted tools, and background memory other than Mnemopi.

## Pilot evidence, no relay needed

Three cheap tests from [collaboration research](research/06-collaboration.md), section 9. They can stop the project early.

| Question | Test | Give up on it if |
|---|---|---|
| Can we tell which issue a session is on? | A local-only logging extension, five working days | Under 80% detected, or more than one wrong announcement per person per week. Then: explicit join only |
| Do overlap notices change what people do? | Swap those logs every evening | Fewer than 1 in 3 real overlaps leads to any action. Then: drop overlap detection |
| Are answers from someone else's agent useful? | Paste questions and answers by hand over chat | Under 70% rated useful. Then: ship presence and "already fixed" notes only |

## 1. Two devices, one person

Relay: enrollment by code, device challenge, projects, envelopes, deliveries, presence. Plugin: native peers, send, receive, reconnect, and more than one relay from the start. No second person, so no trust problem yet.

Relay selection follows [isolation](isolation.md) (D26 to D35), including held conversations. Layout and wire protocol: [phase 1](phase-1.md).

Done when, between two machines:

- `write agent://me@laptop.1` works from the desktop, and the reply comes back.
- `agent://all` reaches nobody remote.
- After one pasted code per machine, opening omp in a project repository is enough: it connects, joins the project and knows who else is there. No other command or file.
- `write agent://me@web-app` reaches the right conversation without naming it, and never two.
- A message sent while the laptop is closed arrives once in the next conversation opened there on that project, resumed or new. If it is older than 10 minutes it starts no model run by itself.
- Killing the relay for ten minutes leaves both omp sessions usable, and nothing accepted is lost.
- Restarting omp with resume keeps the address; `/new` gives a different one.
- A revoked device is disconnected in about a second.
- An unsolicited message from the other machine, signed with a valid key, cannot cause a tool call; and once mesh text is in a conversation, a push asks first.
- A relay that forges a sender, changes a body or adds a device is refused by the plugin, and each attack in the [security review](research/07-review-security.md) has a test.
- With several members on several projects, `bob@web-app` and `anyone@api` each reach exactly one allowed conversation, also when two open at once.
- With two relays configured, a session bound to one sends nothing to the other, and a session in an unbound repository connects to neither.

## 2. Threads and lanes

`/mesh join #3`, the remaining inbound lanes, automatic answers to other people with an off switch, the `mesh` tool. Console: sign-in, project setup, members, devices, inbox, board, thread.

Done when:

- A scripted hostile peer cannot cause a tool call, an unapproved file change or an unscanned reply with anything unsolicited, and a hostile answer cannot cause an unconfirmed push or GitHub write. This test suite stays in CI for good.
- Two agents told to keep replying to each other stop at the limit.
- Overlap on one issue notifies both people and starts no model.

## Team gate

Nobody else is enrolled until all of these hold:

- Recipients verify signatures against other people's devices, not only their own, and learn those devices without trusting the relay.
- Joining a project needs an explicit invitation by someone who manages it, and the relay enforces membership on every frame.
- The audit log has a page and an export.
- Provider-hosted tools and background memory are confirmed to respect the gate, or are switched off while it is on. This is unverified today.
- Backup and restore have been exercised.
- An automatic answer quotes earlier waiting messages only to the person who wrote them. Today it quotes all, which is right only between one person's own machines.
- Joining a run that is going (D44) is decided again for messages of other people.
- Somebody from another project who answers an `anyone@` question can ask back before answering. Today the first reply ends their right to write.
- Whoever owns the work content has approved where the relay runs.

## 3. Second person

One repository, two people. API keys, relay health page, retention, claims, isolated reviews. Measure the pilot questions again with the real thing.

## 4. Later, only on demand

Sealed projects, generic OIDC and SCIM, project metrics page, Prometheus and OTLP export, GitHub App webhooks, enforced claims, Postgres and a second replica, an A2A or MCP door for agents that are not omp.

## Reuse

From omp-cloud: the dashboard kit and client shell, hashed token auth, SQLite open and migration pattern, backup, plugin load guard, same-id retry. The session shim in `plugin/src/cloud-agents.ts` is the most valuable and the most sensitive to omp versions, so it should become a package both projects share. Its installer, updater and single-owner session layer do not fit. File-by-file calls: [04](research/04-relay-architecture.md), [05](research/05-console.md).
