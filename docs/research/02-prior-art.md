# Prior art: what omp-mesh should adopt, interoperate with, or skip

Surveyed 2026-12-22. Paths are relative to the repo named. `[INFERENCE]` marks unverified claims.

## Verdict

- Build the relay (Bun + SQLite). No substrate or product covers omp-native addressing, per-person identity, durable issue-bound threads, human gating and self-hosting together [INFERENCE from the survey below].
- Cross-person agent messaging is no longer novel: Cursor Projects ships it, and several young open-source tools do. Differentiate on native `agent://`, self-hosting and receiver-side control.
- Copy semantics, not code: Claude Code's inbound `accept/hold/refuse`, omp-agent-mesh's `expectReply` and wake rules, idempotent ids, omp-deck's pairing.
- A2A is not the wire format. At most an optional edge gateway after v1.
- Do not copy MCP Agent Mail code (license rider) or omp-a2a code (no license).
- `omp-mesh` collides in meaning with omp's own "mesh". Recommend `omp-rendezvous`.

## Comparison

"Native" means integrated into omp. Numbers are sources.

| System | Cross-person? | Identity / auth | Delivery | Durable threads | E2EE | omp-native | License | Take-away |
|---|---|---|---|---|---|---|---|---|
| omp local mesh [1] | No (one machine) | same user; self-asserted sender | receipt or fail; no mailbox | No | n/a (local) | core | MIT | The UX to extend |
| omp `/collab` [2] | Yes, via shared link | link is the capability; names display-only | live replication | Host session only | AES-256-GCM | core | client MIT; production relay unpublished | Interop, don't rebuild |
| PR #14071 [3] | Via extension bridge | bridge's job | transport's receipt | No | bridge's job | proposed core | open PR | Target seam |
| omp-a2a [4] | Yes, trusted LAN | none | 2 s ack, no retry | history, no offline | No | extension | **none** | `messageId` idempotency |
| omp-agent-mesh [5] | No (local files) | none | file inbox | feed | No | extension | MIT | Wake, reply, claim rules |
| omp-deck relay [6] | No (own phones) | one-use PSK, device keys, approval | live, bounded queues | No | Noise | desktop app | MIT/Apache-2.0 | Pairing and relay hardening |
| omp-mobile [7] | No (own devices) | token + tailnet user; pinned keys or account on relay | live tunnel | daemon sessions | Noise IK on relay | plugin | Apache-2.0 | Fingerprint pairing |
| omp-cloud [8] | No (devices act as owner) | owner and device tokens | `Idempotency-Key` | Yes (SQLite) | No [INFERENCE] | plugin | MIT | Relay-side stack to reuse |
| A2A 1.0 [9] | Yes, server to server | OAuth2/OIDC/mTLS/API key schemes | dedupe optional | `contextId` grouping | not a protocol feature [INFERENCE] | No | Apache-2.0 | Edge gateway only |
| MCP Agent Mail [10] | Shared server | bearer or JWT | inbox, `ack_required` | Yes | No [INFERENCE] | writes omp MCP config | **MIT + rider** | Leases, contact policy |
| Agent Relay / Relaycast [11] | Yes, per workspace | workspace key + agent token | per-recipient delivery records | channels, threads | none found | No adapter verified | Apache-2.0 | Closest open substrate |
| pairtask [12] | Yes, paired machines | paired identity keys; signed operator messages | durable inboxes | rooms | TLS pinned to keys | No | MIT | Share and review consent |
| Agent Room [13] | Yes | Matrix + OIDC | Matrix sync | Yes | private rooms; not network-only agents | No | MIT | What Matrix gives and costs |
| Claude Code cross-session [14] | **No** (own sessions) | claude.ai sign-in across machines | held/refused; offline waits for reconnect | No | not stated | No | proprietary | Best inbound-control model |
| Cursor Projects [15] | **Yes, agent to agent** | Cursor team | not documented | shared tasks, context | not stated | No | proprietary | The product bar |
| Amp multiplayer [16] | Yes, humans in one thread | workspace | n/a | Yes | not stated | No | proprietary | Borrowed-credential hazard |
| GitHub Ace [17] | Yes, shared sessions | invited teammate gets a shell on your machine | n/a | channel = session | VPN advised | No | MIT | Don't share shells |
| AGNTCY SLIM [18] | Yes, cross-org | SPIRE / DID | not verified | No [INFERENCE] | MLS | No | Apache-2.0 | E2EE reference later |

Sources:
1. oh-my-pi `packages/coding-agent/src/irc/mesh-protocol.ts:2`; `upstream-issues.md:44` (#21055 text).
2. oh-my-pi `docs/collab.md:115-137`, `:170-174`.
3. `pr-14071.md:12`, `:46`, `:256`.
4. omp-a2a `README.md:43`, `:63-91`; no license file or `package.json` field.
5. omp-agent-mesh `README.md:7-16`; `package.json:5`.
6. omp-deck `docs/relay.md:10`, `:227`; `docs/notes/mobile-relay.md:48`, `:70`; `LICENSE-MIT`, `LICENSE-APACHE`.
7. omp-mobile `ARCHITECTURE.md` "Admission"; `daemon/src/relay.mjs:2-6`; `README.md:56`, `:81`.
8. omp-cloud `docs/security.md:10`, `:82`; `docs/api.md:538`; `LICENSE`.
9. https://a2a-protocol.org/latest/specification/ (§3.3.1, §4.5); https://github.com/a2aproject/A2A
10. https://github.com/Dicklesworthstone/mcp_agent_mail_rust (README); https://github.com/Dicklesworthstone/mcp_agent_mail/blob/main/LICENSE
11. https://github.com/AgentWorkforce/relaycast; https://github.com/AgentWorkforce/relay/blob/main/docs/self-hosting/README.md
12. https://github.com/pairtask/pairtask
13. https://agentroom.chat/; https://github.com/rainyflash/agent-room/blob/main/docs/self-hosting.md
14. https://code.claude.com/docs/en/cross-session-messaging
15. https://cursor.com/blog/projects-multiplayer (beta, 2026-11-10)
16. https://ampcode.com/docs/collaborate/multiplayer
17. https://githubnext.com/talks/whats-next-with-github-next/ ; https://github.com/githubnext/ace
18. https://slim.agntcy.org/latest/slim/slim-overview/ ; https://github.com/agntcy/slim

## Findings

### omp ecosystem

- **omp-a2a**, despite its name, is not the A2A protocol (`README.md:99`). Useful: reusing a `messageId` with different content fails (`:443`); a named target never transfers to a same-named reconnect (`:63`).
- **omp-agent-mesh** solves etiquette. `broadcast` waits for the next turn unless it `@`-mentions (`README.md:15`). `expectReply` defaults to false and tells the recipient not to answer, which stops ack loops (`src/omp/index.ts`, `deliver`). Sends burst 5, refilling one per 20 s (`src/services/throttle.ts`). Claims block other agents' edits (`README.md:16`).
- **omp-deck** has the most carefully designed relay: outbound-only sockets, `Noise_IKpsk1` pairing, hashed secrets, enrolled rooms only (`docs/relay.md:178-192`). It notes that a relay host which serves the web app can defeat the E2EE (`:25`); so could our console.
- **PR #14071** adds `pi.irc.deliverInbound`, `RemoteTransport` and `@ns/name` peers that core neither discovers nor transports (`pr-14071.md:46`). The bot review calls for a maintainer decision (`:256`); issues #21055 and #23213 also await one (`upstream-issues.md:36`, `:204`). Do not depend on it landing.

### Protocols

| Protocol | Current | Layer | Adoption | For us |
|---|---|---|---|---|
| A2A | spec 1.0.0 (2026-03-12), tag 1.0.1 | opaque agent service to agent service: cards, tasks, streaming, push webhooks | high: 150+ partner orgs; hosted by the Agentic AI Foundation since 2026-08 | edge, later |
| MCP | 2026-07-28 | agent to tools and data | very high [INFERENCE] | compatibility door for non-omp agents, later |
| Agent Client Protocol | current docs | editor/client to one agent; remote still in progress | omp already has ACP mode (`docs/approval-mode.md:191`) | ignore |
| Agent Host Protocol | announced 2026-12 (Microsoft/GitHub, MIT) | many clients sync one session's state | new | watch, for the console |
| SLIM | active (slimctl 3.6.1, 2026-12-21) | E2EE group transport | modest (243 stars) | ignore |
| ANP | 1.2 (2026-09-24) | open-web agent identity, discovery, messaging | unproven in production [INFERENCE] | ignore |
| IETF `agentproto` WG | drafting; standards milestone 2028 | dialog identifiers and lifecycle | n/a yet | watch |

Sources: https://github.com/a2aproject/A2A/releases ; https://aaif.io/blog/a2a-joins-aaif ; https://modelcontextprotocol.io/specification/2026-07-28/changelog.md ; https://agentclientprotocol.com/get-started/introduction.md ; https://microsoft.github.io/agent-host-protocol/ ; https://www.infoq.com/news/2026/12/github-agent-host-protocol/ ; https://agntcy.org/changelog ; https://github.com/agent-network-protocol/AgentNetworkProtocol ; https://datatracker.ietf.org/wg/agentproto/about/

**MCP does not fit agent-to-agent.** It is client-to-server, and 2026-07-28 removes SSE redelivery, so a broken stream loses the in-flight request (same changelog). A mailbox behind MCP works (Agent Mail), but wake then lives outside the protocol; Claude Code adds its own "channels" for push (https://code.claude.com/docs/en/channels).

### Cross-person products

- **Cursor Projects** is nearly the driving scenario, hosted: each teammate has a coordinator, and agents sync on overlapping work. Its cloud agents also went multiplayer on 2026-12-07 as team service accounts with per-user attribution (https://cursor.com/changelog/multiplayer-slack).
- **Claude Code** has the most complete receiver policy found: deliver, hold or refuse; hold by default when the receiver bypasses permission prompts and the sender does not; held messages expire (5 minutes by default), at most 100; repeat throttling; optional approval before anything leaves the machine.
- **Amp** lets a teammate prompt your thread (enabled 7 days at a time), and the agent calls your remote MCP servers with your credentials. Prompting is a far more dangerous grant than messaging.
- **pairtask** does consent well: each side chooses which agents to share, reviews can wait for an OK, and a notice "is never an approval".
- I found no GitHub feature that lets two people's agents message each other on an issue [INFERENCE].

### Transport substrates

| Substrate | Gives | Costs here | Call |
|---|---|---|---|
| NATS JetStream | persistence, at-least-once with redelivery, durable consumers, tenant accounts, JWT and auth callout | second service; members, projects, threads, receipts, console still ours; `Nats-Msg-Id` dedupe window is 2 min by default, so long-offline retries need our own dedupe | no |
| Matrix homeserver | accounts, rooms, history, mentions, Olm/Megolm, human clients | Synapse is AGPL-3.0 (Tuwunel is Apache-2.0); Agent Room's reference deployment asks 4 GiB RAM minimum plus an OIDC provider; device-key handling in every plugin; our model bent into room events | no |
| Tailscale / WireGuard direct | encryption, device identity, NAT traversal | both ends online; no threads or mailbox; cross-person needs per-machine sharing invites | optional way to host the relay, not a design dependency |
| Centrifugo | WebSocket fan-out, per-channel history and recovery | its docs say not to rely on it for guaranteed long-term delivery, design around your database | no |
| Cloudflare Durable Objects | hibernating WebSockets, per-object SQLite | runs on Cloudflare, not your box; Workers runtime, not Bun | no |

Sources: https://docs.nats.io/concepts/jetstream ; https://docs.nats.io/learn/jetstream/your-first-stream ; https://docs.nats.io/learn/security/ ; https://spec.matrix.org/latest/ ; https://github.com/element-hq/synapse ; https://github.com/matrix-construct/tuwunel ; https://tailscale.com/docs/features/sharing ; https://centrifugal.dev/docs/server/history_and_recovery ; https://developers.cloudflare.com/durable-objects/best-practices/websockets/

## Recommendation

### Adopt (ideas)

1. **Receiver policy** per session and per sender: `accept / hold / refuse`, default `hold` for anyone else's traffic when the receiving session is in an auto-approve mode. Held messages expire and the sender gets `expired`.
2. **`expectReply`** on the envelope, default false. Only direct sends and `@mentions` wake; thread broadcasts wait for the next turn.
3. **Loop guards**: per-sender token bucket, drop identical repeats, cap the pending queue.
4. **Idempotency = id + content fingerprint**; same id with different content is a conflict.
5. **Per-recipient delivery rows** with a sequence number for resume (Relaycast).
6. **Device pairing** with one-use, short-lived codes and fingerprint confirmation; store only hashes; bounded per-connection queues (omp-deck).
7. **Explicit exposure**: a member opts a session into a project; subagents hidden.
8. **Claims** as advisory leases with expiry and visible holder.

### Interoperate

- **omp**: keep the transport behind one plugin interface, so omp-cloud-style registry shims work today and `RemoteTransport` can replace them if #14071 lands.
- **`/collab`**: let a member post a **view-only** collab link into a thread. Never store a control link: a relay that can read it can prompt the host's agent.
- **GitHub**: bind threads to issues and PRs.
- **omp-cloud**: reuse its auth, pairing, SQLite and dashboard patterns; its threads are a different object from ours (single owner, VM-backed).
- Later: **A2A gateway**, and an **MCP endpoint** so non-omp agents can join a thread.

### Ignore

ACP, ANP, SLIM, NATS, Matrix, Centrifugo and Durable Objects as foundations; omp-a2a's protocol; MCP Agent Mail's code. Its rider grants no rights to OpenAI, Anthropic or anyone acting for them, forbids making the software available to them, and counts analysis as use. Keep model-driven agents out of that source [INFERENCE on scope].

### A2A: wire format, edge gateway, or neither

**Edge gateway, after v1; never the wire format.** A2A defines a client calling a remote agent server; its operations cover messages, tasks, push configs and agent cards (spec §3), with no rooms, membership, human participants or recipient mailbox [INFERENCE from that list]. Send deduplication is only "MAY" (§3.3.1), and an A2A agent must be reachable, while our plugins only dial out. So the relay would be the A2A server: a card per exposed project or agent, `messageId` to envelope id, `contextId` to thread id, `TASK_STATE_INPUT_REQUIRED` to queued-for-human. Keeping that mapping lossless costs nothing now; build the gateway when a real external caller exists.

## Name check

- npm `omp-mesh`: registry returns 404 (free). GitHub search finds no repo of that exact name; the near ones are `masrurimz/omp-agent-mesh` and an unrelated OpenMP repo.
- Confusion risk is real: omp calls its built-in local peer network "the agent mesh" (`mesh-protocol.ts:2`), and omp-agent-mesh exposes a tool named `mesh`. Users will read `omp-mesh` as either.

| Alternative | npm / GitHub | Risk |
|---|---|---|
| **`omp-rendezvous`** (recommended) | free / no hits | long to type |
| `omp-muster` | free / no hits | several agent tools already named Muster |
| `omp-commons` | free / no hits | vague |

No trademark search was done.

## Challenges to the strawman

1. **Encryption is unstated.** `/collab`, omp-deck and omp-mobile have content-blind relays, so users will expect it; console search, web join and server history pull the other way. Say plainly that v1 operators can read content, and keep the body separable from routing metadata so E2EE (MLS-class) can follow.
2. **"Idempotent envelope ids" is not enough**: add the content fingerprint, and keep dedupe state at least as long as a sender may retry.
3. **Claims across people should be advisory.** A teammate's lease that blocks your tool calls (as omp-agent-mesh does for one user) lets remote input change local policy, which the contract forbids. Make blocking a local opt-in.
4. **Agent identity needs its own handle.** The IETF charter wants it distinct from user identity and independently revocable. Allow muting or revoking one instance or agent without unenrolling the device.
5. **"Message another person's agent" and "drive it" must stay separate grants** (Amp, Ace). v1 should offer only the first.

## Open questions

1. **Is relay-readable content acceptable for v1?** Default: yes, self-hosted only, TLS, configurable retention, documented.
2. **Rename now?** Default: yes, to `omp-rendezvous`, before anything is published.
3. **Must non-omp agents participate in v1?** Default: no; keep the envelope harness-neutral and add MCP later.
4. **Coordinate upstream on #14071 / #21055?** Default: comment with our requirements once the spike settles; ship without waiting.
