# Roadmap

Each phase ends with something that can be shown to work or fail. Direct messages on shared projects shipped in 0.4.0, GitHub display-name hints in 0.5.0, and live cross-account messaging between two people has been verified over a public relay endpoint with invited GitHub accounts. The [team gate](#team-gate) covers rollout, not a switch or another enrollment step.

```mermaid
flowchart LR
  P0[0 Probes] --> P1[1 Two devices, one person]
  P0 --> E[Pilot evidence]
  P1 --> P2[2 Project messages]
  E --> P2
  P2 --> G{Team gate}
  G --> P3[3 Team rollout]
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
- With several members on several projects, a message to one's own `alice@web-app` reaches exactly one allowed conversation, also when two open at once.
- With two relays configured, a session bound to one sends nothing to the other, and a session in an unbound repository connects to neither.

## 2. Project messages

Claims and changed files stay between one person's own agents (D57). An overlap on the same issue notifies both people without starting a model. Between people the supported path is encrypted direct text (D61) with a recipient inbox in omp (D64). Threads and review runs are separate proposals.

## Team gate

These are the conditions for rolling out direct project messages. They apply equally to new and existing members. They do not authorize putting a relay on the internet.

- **Access.** An admin grants a project directly or through a team. Either is sufficient; listing a project, joining a relay or holding a role is not. Removing one grant changes nothing if another remains. Losing the last grant stops delivery, including pending messages, on open connections too.
- **Identity.** Accept trust on first use: the authenticated relay introduces each member's first active vouched device. A malicious introduction can impersonate that member. Remember the key per relay and member, verify signed device bindings, and require a chain of same-person endorsements for additional devices. Reject silent replacement and exclude revoked devices.
- **Delivery.** Check that a sealed `bob@web-app` reaches one eligible conversation, including after reconnect, and `bob@desk.1` never moves to another. No plaintext fallback, cross-account `anyone@`, progress, automatic protocol replies or `reply_to`. Recheck identity, project and grant before handing text to omp. Keep [attack tests](phase-1.md#attacks-and-their-tests) for tampering, replay and revocation.
- **Rollout.** Update the relay first, then plugins on both sides. The relay withholds project offers from older plugins; updated plugins refuse project offers from older relays. An old pair still allows automatic wake. Check that own mail remains automatic unless queued on that device.
- **Local control.** Use fresh, unheld project conversations. Check that another person's message waits by default, preview reaches no model, and only a fresh grant can wake an idle agent. Test acceptance, dismissal, timeout, revocation and removal followed by re-entry. Queue must override a shared allowance. No choice may join a busy run, bypass device-local limits, change roles or authorize a tool. Treat the text as untrusted, including when deciding what to send back.
- **Isolation.** No dedicated profile or daemon required. Check out-of-project reads, unrelated transcripts and local messages. Provider-hosted tools and background memory must respect project boundaries or be off.
- **Operations.** Obtain approval for where the work content passes, review the audit page and export, and exercise backup and restore. Review the existing grants: they now authorize project messages.
- **Release.** Upgrade the relay first. Only then publish the supporting plugin in its own release. Both endpoints need that version and a fresh project conversation. A source change alone updates no installed plugin.

## Internet gate

These are the conditions before recommending a general public internet relay (D51). An owner-operated early test deployment with invited accounts has been run against a public endpoint, while the remaining items below (independent relay and console reviews, claiming the `omp-mesh` npm package name, and rehearsing a break-in response) still stand for general rollout:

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

## 3. Team rollout

One repository, two people. API keys, relay health page, retention, claims, isolated reviews. Measure the pilot questions again with the real thing.

## 4. Later, only on demand

Sealed projects, generic OIDC and SCIM, project metrics page, Prometheus and OTLP export, GitHub App webhooks, enforced claims, Postgres and a second replica, an A2A or MCP door for agents that are not omp.

## Reuse

From omp-cloud: the dashboard kit and client shell, hashed token auth, SQLite open and migration pattern, backup, plugin load guard, same-id retry. The session shim in `plugin/src/cloud-agents.ts` is the most valuable and the most sensitive to omp versions, so it should become a package both projects share. Its installer, updater and single-owner session layer do not fit. File-by-file calls: [04](research/04-relay-architecture.md), [05](research/05-console.md).
