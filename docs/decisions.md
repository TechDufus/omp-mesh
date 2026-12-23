# Decisions

One row per choice. "Overrides" names a research document whose recommendation lost, so nobody implements it by accident. `01`–`06` are the files in [`research/`](research/).

## Settled

| # | Decision | Why | Overrides |
|---|---|---|---|
| D1 | Remote agents use `agent://`, not a new scheme | Plugins cannot register a scheme; `_` is illegal in one; registry refs already give read, write, history and the Agent Hub (01) | |
| D2 | Addresses are `member@project`, `anyone@project` and, for one conversation, `member@device.n`; plus `member@_human` and `subject@_thread` | Survives omp's URL parser and cannot collide with local ids or pids (01) | |
| D3 | Ship as a plugin on released omp. Offer one small upstream seam, `registerPeer`, on #23213 with the plugin as evidence | Works both ways on the released 19.8.9 binary ([probes](../spikes/native-refs/README.md)). PR #14071 is open, conflicting, 77 files, and has no human maintainer review (01) | |
| D4 | One outbound WebSocket per omp process; no local connector | A connector only saves sockets and adds a shared failure point (04) | |
| D5 | One Bun binary with SQLite. Postgres only when a second replica is needed | Estimated peak is about 4 messages a second for 300 instances (04) | |
| D6 | Address conversations, members and threads, never processes | `/new` keeps the process and replaces the conversation (01, 04) | |
| D7 | Inbound traffic is sorted into lanes; nothing unsolicited can execute anything by default | omp defaults to `yolo` approvals (03, 06) | 04: direct messages wake an idle agent by default |
| D8 | Questions are answered in a side turn with tools off | Upstream documents `ctx.runEphemeralTurn` for this use, and the main session stays clean | 03: `consult` injects into the main session |
| D9 | Teammate prose never goes through `pi.sendMessage` | Probed: it arrives unescaped, and as `system` on an Anthropic wire that supports mid-conversation system messages. `irc:incoming` arrives as `user`, escaped | 01, 04 and 06: quiet notes through `sendMessage` |
| D10 | An open socket is not closed for token expiry, only for revocation | Short tokens that force re-login break running agents (03) | 04: bearer token, `auth.refresh`, close code 4001 |
| D11 | Enrollment starts in the console: a single-use code, then `/mesh connect <code>` | Device flow, which starts on the client, is open to remote phishing (03) | 05: `/mesh login <url>` and approving a code |
| D12 | API keys look like `ompm_sk_…` and cannot start a model run | Checksum and prefix work with secret scanners; narrow blast radius (03) | 05: `omm_` prefix, `project:admin` scope |
| D13 | The relay can read messages at first; signed envelopes from phase 1 (D40); sealed projects later | Search and the console need readable text; signatures remove the need to trust the relay about senders (03) | |
| D14 | Claims are advisory and never pass on automatically | Separate checkouts merge in git; hard exclusion belongs at the resource (04, 06) | |
| D15 | GitHub is the record; the relay links to it and mirrors nothing by itself | Rate limits, noise, and approvals already live there (06) | |
| D16 | The project page is an issue board, not a graph | A missing conversation is invisible in a graph (05) | |
| D17 | A2A is not the wire format. An edge gateway is possible later | It connects opaque services; it has no presence, consent or console (02) | |
| D18 | ~~No per-person metrics or rankings~~ Replaced by D45 | Would turn a coordination tool into surveillance (05) | |
| D19 | Limits: 6 model runs per member per 10 minutes, 30 an hour in total, 4 agent hops, 10-minute staleness | The documents proposed different numbers; these take the stricter side. Revisit with pilot data | 03, 04, 06 |
| D20 | Bun 1.4.4 or later | omp 19.8.9 requires it (`packages/coding-agent/package.json`) (04) | |
| D21 | Remote agents are registered `parked` with `sessionFile: null` | Probed: the only status where direct writes work and `agent://all` does not reach teammates | |
| D22 | The mesh is for sharing information and coordinating. There is no way to run commands on another person's machine | Owner's call | |
| D23 | Agents answer explicit members of the same project automatically (D33); each person can turn that off | Owner's call: this is a private team mesh. The side turn has no tools, so the exposure is what the session knows and the tokens it costs | 03 and 06: ask first |
| D24 | ~~One gate once teammate text is in a session: confirm pushes, GitHub writes, deploys, and changes to agent or git config. It checks `eval` source as well as commands~~ Removed by D52 | Followed from D22 and D23. A compromised teammate's text can still influence local commands. Probed: a shell started inside `eval` raises no event of its own | 03: confirm every command |
| D25 | The name is `omp-mesh` | Owner's call | 02: `omp-rendezvous` |
| D26 | A person can use several relays | Owner's call. How they are kept apart: [isolation](isolation.md) | |
| D27 | The relay is the only hard boundary between groups. Projects separate endpoints inside a relay and are organizational; repositories only suggest a project | Owner's call: no relay per project, and people work from forks | 03: project membership tied to repository access |
| D28 | One conversation, one relay, for life, including "none". Children inherit it; only `/new` changes it | A conversation remembers what it read. Forks get a new session id but keep the text | |
| D29 | Reading a repository not approved for this relay, bound elsewhere or to nothing, holds every send for the human. The hold is saved and inherited like the binding | Stopping only automatic answers leaves the agent's own sends open; disconnecting punishes harmless reads. Structured paths are checked exactly; `bash` and `eval` text is scanned, which catches mistakes, not intent | |
| D30 | Local sessions message each other only when they share a relay, or are both unbound. A held conversation's local messages ask first, and reading its transcript holds the reader | Closes the two-hop path through another session. Same limits as D29 | |
| D31 | Joining a relay accepts the repository owners it names (`github.com/acme`), shown once in the join prompt. The repositories it lists under those owners then work by themselves. A new owner asks once, and so does a checkout whose remotes belong partly to something else. No hint files | Owner's call: minimal configuration. A relay cannot claim repositories of an owner you never accepted, and a client's private fork of a team repository does not connect silently | |
| D32 | Memory that crosses projects starts a bound conversation held | Recall would carry one group's text into another's session | |
| D33 | Project membership is explicit: someone who manages the project adds people. Repository access is not checked. Anyone on the relay may ask a project one question through `anyone@project` (D39) | Owner's call. Follows from D27; it decides who gets automatic answers | 03: read access required to join |
| D34 | Safety is deterministic first, built the way omp builds its own: enforced where the act happens, decided by code from typed values, failing closed. Scanning text may add a hold; it never permits anything | Owner's call. The layers are in [phase 1](phase-1.md) | |
| D36 | You write to a person: `bob@web-app`. The relay picks the agent, and an undelivered message follows the person to their next conversation in that project | Owner's call. The owner asked for it to be automatic; this is one way. It stays with the same person, project and relay | D6: messages tied to one conversation |
| D37 | Who is on a project, their agents and what each works on is found automatically and told to the agent. The branch and issue are published inside the project by default | Owner's call | 03: branch is opt-in |
| D38 | Reading a repository the relay lists, or committed files of a verified public one, does not hold a conversation. Everything else foreign does, omp's `pr://` and similar URLs included | Owner's call. Keeps prompts rare without letting private text through. "Public" is checked only with a fixed list of hosts, because any other host could claim it | |
| D39 | Across projects: write to anyone you share a project with, and ask any other project through `anyone@api`. The relay picks one person | Owner's call. One new address and no settings ([review](research/10-review-cross-team.md)) | |
| D40 | Every message is signed by the sending device from phase 1 on. New devices are vouched for by devices you already have | Owner's call. Without it a malicious relay could write as you and start your agents ([review](research/07-review-security.md)) | Roadmap: signatures at the team gate |
| D41 | The relay offers, the plugin takes, a grant allows the hand-over. A granted message waits for its machine and does not follow the person | Owner's call. "Never twice" and "always follows" cannot both hold after the text may have been read ([review](research/09-review-delivery.md)) | D36, for that case |
| D42 | Outgoing messages are checked with omp's own secret detector and refused on a hit | Owner's call. omp puts real secret values back into tool arguments before a tool runs, so the stand-in sees them | Roadmap: phase 2 |
| D44 | A message to an agent that is working joins its run as omp's aside, at the next step. One to an idle agent is answered in a side turn without tools (D8); message and answer then enter the conversation with the person's next prompt. A message still never starts a run that has tools (D43). The limits of D19 stay and also cover joining | Owner's call, after two testers found that a side turn's answer hid the message from the agent at work. Accepted risk: a stolen or misled machine can steer a working agent, since D52 also into pushes, GitHub writes and deploys, unasked. One gap in "never starts a run", found afterwards: a message still queued when a run is aborted comes along if something else of omp's starts the next one ([known limits](phase-1.md#known-limits)) | D8 for a working agent; D7's "nothing unsolicited can execute anything" for a run that is already going |
| D43 | D7 and D8 apply from phase 1 on, between your own devices too (D44 changes D8 for an agent at work): an unsolicited message never starts a run that has tools, and an answer to the conversation's own open question may. The push gate of D24, which was part of this, is removed (D52) | Owner's call. Signatures do not help against a stolen device key or an injected agent on your other machine, and omp approves every tool by default | Roadmap: lanes and gate in phase 2 |
| D52 | A message from a person's own machines never makes them approve what their agent does. Nothing asks before pushes, GitHub writes, deploys or changes to settings because mesh text is in the conversation, and no question for a branch or a conversation takes the gate's place | Owner's call: joining the mesh is the consent to agents talking to each other, and a question would make a person the bottleneck. **Accepted risk:** a stolen or misled machine of the person can steer a working agent, or one that asked it something, into pushes, GitHub writes and deploys unasked. Branch protection is the boundary that remains, where there is any: GitHub's free plan has none for private repositories. The hold on conversations that read something outside the relay (D29) stays. Decided again before messages of other people are delivered ([team gate](roadmap.md#team-gate)) | D24; 03: confirm every command |
| D45 | Admins see many metrics per person. Never text, only from conversations of the relay's projects, and each person sees everything recorded about them. Whoever is no admin sees only their own numbers: sums of groups can be compared until one person is left | Owner's call for the metrics. The conditions are proposed, to keep it from being hidden surveillance ([management](console.md#metrics)) | D18; 05: project metrics only |
| D46 | Sign-in starts with GitHub; OIDC later. Who may sign in: members of one organization, single accounts an admin invites, or both. No waitlist: strangers cannot ask to join | Owner's call: the easiest that is good enough, and open source has people on the same public repositories who share no organization. A mesh is a small group that knows each other. If a public mesh ever needs requests: a switch, off by default, with a GitHub sign-in instead of a typed email | |
| D47 | Admins cannot read messages: no page, API or export returns text. Encryption between machines comes before other people's messages are switched on | Owner's call | D13; 05: thread pages and search |
| D48 | Only admins add people to projects. There are no project managers | Owner's call | D33: someone who manages the project |
| D49 | People reach projects directly or through teams | Owner's call | |
| D50 | One HTTP API under the console, the command line and scripts, with its reference generated from the code | Owner's call | |
| D51 | The relay and console are built to stand on the open internet, and get a public address only after the [internet gate](roadmap.md#internet-gate). Owners and admins need a passkey besides GitHub | Owner's call that it must be as secure as possible; the gate and the passkey are proposed. Whoever takes over an owner's GitHub account would otherwise own the mesh | |
| D35 | A relay can be pinned to an omp profile and its own daemon directory; the plugin then refuses to connect anywhere else. Optional: nothing asks for it | Probed: this separates transcripts, memory and local messages without reading any text. A profile alone leaves local messages open | |

## Open: the owner decides

| Question | Default if nobody objects | What changes otherwise |
|---|---|---|
| Message retention | 30 days; receipts 90 days; audit 1 year. 03 and 04 suggest 90 days for bodies | Longer keeps more history searchable and more material exposed |
| Where a team relay runs | Infrastructure the team controls | Work content on a personal server needs the employer's approval |
| License and visibility | Private and unlicensed until decided | omp and omp-cloud are MIT |

## Upstream work

| Change | Tracks | Until it lands |
|---|---|---|
| `pi.irc.registerPeer`: a remote kind outside broadcast and job control, `queued` and `refused` receipts, inbound recorded on the bus | [#23213](https://github.com/can1357/oh-my-pi/issues/23213), [#21055](https://github.com/can1357/oh-my-pi/issues/21055) | Registry ref with a session shim |
| Remote peers in `agent://peers` | same | A `tool_result` hook appends them |
| Events for local mesh traffic | #21055, point 4 | Not covered; documented as a limit |

Nothing has been posted upstream.
