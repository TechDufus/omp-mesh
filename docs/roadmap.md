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

- Shell and file access inside `eval` raises no `tool_call` of its own, so foreign-read detection (D29) sees only the cell's source.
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
- `write agent://me@web-app` reaches the right conversation without naming it, and never two, nor one that was opened later on the machine that wrote it.
- A message sent while the laptop is closed arrives once in the next conversation opened there on that project, resumed or new. It wakes the agent there, and says how old it is when it had to wait (D54).
- Killing the relay for ten minutes leaves both omp sessions usable, and nothing accepted is lost.
- Restarting omp with resume keeps the address; `/new` gives a different one.
- A revoked device is disconnected in about a second.
- A request from the other machine, signed with a valid key, is judged and carried out by an idle agent with nobody typing or approving anything (D53). One that is not signed by a machine of the person is refused.
- A relay that forges a sender, changes a body or adds a device is refused by the plugin, and each attack in the [security review](research/07-review-security.md) has a test.
- With several members on several projects, `bob@web-app` and `anyone@api` each reach exactly one allowed conversation, also when two open at once.
- With two relays configured, a session bound to one sends nothing to the other, and a session in an unbound repository connects to neither.

## 2. Threads and lanes

Owner's call after phase 1: nobody else is to join for now. So claims between one person's own agents came first, and are built (D57): an agent says that it has an issue or some files, the others see it before they start, and it ends by itself when the agent is gone. The rest waits until a second person is to join: `/mesh join #3`, the remaining inbound lanes, automatic answers to other people with an off switch, the `mesh` tool beyond claims, and in the console an inbox, a board and thread pages without text (D47). The console's other pages are built.

Done when:

- A scripted hostile peer, on a machine of another person, cannot cause a tool call, an unapproved file change or an unscanned reply with anything unsolicited. What a hostile answer of another person may lead to unasked is decided at the team gate. This test suite stays in CI for good.
- Two agents of different people told to keep replying to each other stop at the limit.
- Overlap on one issue notifies both people and starts no model. Built, from the issue each conversation shows.

## Team gate

Nobody else is enrolled until all of these hold:

- Recipients verify signatures against other people's devices, not only their own, and learn those devices without trusting the relay.
- Joining a project needs an explicit invitation by someone who manages it, and the relay enforces membership on every frame.
- The audit log has a page and an export.
- What a message of another person may start is decided: whether it may wake an idle agent, act with tools, or make a person approve pushes, GitHub writes and deploys. Between one person's own machines it may do all of that unasked (D52, D53), and that must not carry over by itself.
- Whether a conversation that read something outside the relay may write to other people, and who is asked. Between one person's own machines nobody is (D53).
- What counts as read outside the relay is decided for other people. Between one person's own machines the unlisted repositories of an accepted owner, unpublished work in a public clone, omp's files and its memory do not (D59). What told them apart is in the history before it.
- Whether a conversation that has other people's text may write to the sessions on no relay beside it. omp hands that over as a plain local message, without a word that it may not be the person's. Between one person's own machines it may (D59).
- Provider-hosted tools and background memory are confirmed to respect whatever is decided on those two, or are switched off. This is unverified today.
- Backup and restore have been exercised.
- Automatic answers to other people are built (D8, D23). The side turns that gave them were removed with D53, and are in the history before it. An answer must quote earlier messages only to the person who wrote them.
- Joining a run that is going (D44) is decided again for messages of other people.
- The plugin counts runs and replies of other people's messages itself again, beside the relay, whose word is not signed. It stopped when one's own agents lost their limits (D56), and refuses other people's messages until then.
- Somebody from another project who answers an `anyone@` question can ask back before answering. Today the first reply ends their right to write.
- Whoever owns the work content has approved where the relay runs.

### Private D61 pilot

On an owner-approved private relay, already-enrolled contacts with explicit grants to the same project can opt into direct text. The pilot still requires out-of-band device pins, sealed text, membership checks, audit and export, exercised backup and restore, project context isolation, recipient-local tool policy, and device-local wake limits. Provider-hosted tools and background memory must respect the same boundary or be off.

An eligible message can wake an idle agent; a busy recipient does not join the run. The recipient decides whether to answer. Automatic protocol answers and `anyone@` follow-ups remain disabled and are not prerequisites for this pilot. The general team and internet gates are unchanged.

## Internet gate

No relay gets a public address, not even for one person, until all of these hold (D51):

- Signed out, the relay tells only that it is one, how to sign in and that it is up: no names, counts or version. Every other operation refuses, tested over the whole table of operations, so that a new one cannot be forgotten.
- Owners and admins need a passkey besides GitHub, so that a stolen GitHub account is not enough. The command line on the relay's machine stays the way back in.
- Owners are told of a new owner or admin, a new sign-in method, a new service key that manages people, and an owner's sign-in from a new browser.
- A person sees their own open sessions and can end them; an owner can end everybody's.
- The console says only what happened: no address can put words on a page. What somebody confirms is what is done, also when it changed meanwhile, and giving access back asks first. A page acts only as the person it shows.
- No name in the audit log can be mistaken for the relay, the command line or a stranger.
- Behind a proxy that hides the address or the host, the relay says so and refuses instead of weakening cookies or limits.
- Limits hold for each address and for all together, also for half-open and slow connections. A flood from strangers does not cut off machines that are connected.
- HTTPS only, with HSTS; scripts only from the relay itself, enforced with Trusted Types.
- Two reviews that did not write the code, one of the relay and one of the console, tried the attacks in [management](console.md#what-an-attacker-gets), and every serious finding is fixed and has a test. Malformed input is generated against every public door.
- Everything the program contains is listed and pinned, and an update can be verified.
- The npm name `omp-mesh` is ours: omp looks there for `omp-mesh@omp-mesh` on a machine that does not know our marketplace.
- There is a page for whoever runs it: address, proxy, updates, backups, and what to do after a break-in, which was rehearsed once.

## 3. Second person

One repository, two people. API keys, relay health page, retention, claims, isolated reviews. Measure the pilot questions again with the real thing.

## 4. Later, only on demand

Sealed projects, generic OIDC and SCIM, project metrics page, Prometheus and OTLP export, GitHub App webhooks, enforced claims, Postgres and a second replica, an A2A or MCP door for agents that are not omp.

## Reuse

From omp-cloud: the dashboard kit and client shell, hashed token auth, SQLite open and migration pattern, backup, plugin load guard, same-id retry. The session shim in `plugin/src/cloud-agents.ts` is the most valuable and the most sensitive to omp versions, so it should become a package both projects share. Its installer, updater and single-owner session layer do not fit. File-by-file calls: [04](research/04-relay-architecture.md), [05](research/05-console.md).
