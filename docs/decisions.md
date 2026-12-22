# Decisions

One row per choice. "Overrides" names a research document whose recommendation lost, so nobody implements it by accident. `01`–`06` are the files in [`research/`](research/).

## Settled

| # | Decision | Why | Overrides |
|---|---|---|---|
| D1 | Remote agents use `agent://`, not a new scheme | Plugins cannot register a scheme; `_` is illegal in one; registry refs already give read, write, history and the Agent Hub (01) | |
| D2 | Addresses are `member@handle`, plus `member@_human` and `subject@_thread` | Survives omp's URL parser and cannot collide with local ids or pids (01) | |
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
| D13 | The relay can read messages at first; signed envelopes before team use; sealed projects later | Search and the console need readable text; signatures remove the need to trust the relay about senders (03) | |
| D14 | Claims are advisory and never pass on automatically | Separate checkouts merge in git; hard exclusion belongs at the resource (04, 06) | |
| D15 | GitHub is the record; the relay links to it and mirrors nothing by itself | Rate limits, noise, and approvals already live there (06) | |
| D16 | The project page is an issue board, not a graph | A missing conversation is invisible in a graph (05) | |
| D17 | A2A is not the wire format. An edge gateway is possible later | It connects opaque services; it has no presence, consent or console (02) | |
| D18 | No per-person metrics or rankings | Would turn a coordination tool into surveillance (05) | |
| D19 | Limits: 6 model runs per member per 10 minutes, 30 an hour in total, 4 agent hops, 10-minute staleness | The documents proposed different numbers; these take the stricter side. Revisit with pilot data | 03, 04, 06 |
| D20 | Bun 1.4.4 or later | omp 19.8.9 requires it (`packages/coding-agent/package.json`) (04) | |
| D21 | Remote agents are registered `parked` with `sessionFile: null` | Probed: the only status where direct writes work and `agent://all` does not reach teammates | |
| D22 | The mesh is for sharing information and coordinating. There is no way to run commands on another person's machine | Owner's call | |
| D23 | Agents answer explicit members of the same project automatically (D33); each person can turn that off | Owner's call: this is a private team mesh. The side turn has no tools, so the exposure is what the session knows and the tokens it costs | 03 and 06: ask first |
| D24 | One gate once teammate text is in a session: confirm pushes, GitHub writes, deploys, and changes to agent or git config. It checks `eval` source as well as commands | Follows from D22 and D23. A compromised teammate's text can still influence local commands. Probed: a shell started inside `eval` raises no event of its own | 03: confirm every command |
| D25 | The name is `omp-mesh` | Owner's call | 02: `omp-rendezvous` |
| D26 | A person can use several relays | Owner's call. How they are kept apart: [isolation](isolation.md) | |
| D27 | The relay is the only hard boundary between groups. Projects separate endpoints inside a relay and are organizational; repositories only suggest a project | Owner's call: no relay per project, and people work from forks | 03: project membership tied to repository access |
| D28 | One conversation, one relay, for life, including "none". Children inherit it; only `/new` changes it | A conversation remembers what it read. Forks get a new session id but keep the text | |
| D29 | Reading a repository not approved for this relay, bound elsewhere or to nothing, holds every send for the human. The hold is saved and inherited like the binding | Stopping only automatic answers leaves the agent's own sends open; disconnecting punishes harmless reads. Structured paths are checked exactly; `bash` and `eval` text is scanned, which catches mistakes, not intent | |
| D30 | Local sessions message each other only when they share a relay, or are both unbound. A held conversation's local messages ask first, and reading its transcript holds the reader | Closes the two-hop path through another session. Same limits as D29 | |
| D31 | A relay suggests repositories; the owner approves each one locally. No hint files, and no silent additions | A relay, or anyone who can commit, could otherwise claim repositories | |
| D32 | Memory that crosses projects starts a bound conversation held | Recall would carry one group's text into another's session | |
| D33 | Project membership is explicit: someone who manages the project adds people. Repository access is not checked | Owner's call. Follows from D27; it decides who gets automatic answers | 03: read access required to join |
| D34 | Safety is deterministic first, built the way omp builds its own: enforced where the act happens, decided by code from typed values, failing closed. Scanning text may add a hold; it never permits anything | Owner's call. The layers are in [phase 1](phase-1.md) | |
| D35 | A relay can be pinned to an omp profile and its own daemon directory. The plugin refuses to connect anywhere else | Probed: this separates transcripts, memory and local messages without reading any text. A profile alone leaves local messages open | |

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
