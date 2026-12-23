# omp-mesh security model

> Superseded in part. The `consult` level became a side turn with tools off (D8) that project members can use without asking (D23), and there is no gate between one person's machines (D52): see [decisions](../decisions.md).

Tags: **[M]** MVP, **[T]** before team use (anyone but the owner's own devices), **[L]** later. `omp:` = oh-my-pi at v19.8.9, `omp:CA/` = its `packages/coding-agent/src/`, `cloud:` = omp-cloud. "Default" numbers are design choices.

## Verdict

1. Never rely on the model ignoring hostile text; the recipient's plugin enforces safety in code.
2. Another member's message is held for the human and kept out of model context unless the recipient opts that thread in.
3. Remote text taints the session. Without fresh human input only reads of tracked files and a reply run; afterwards exec and egress need confirmation.
4. Inject only as `irc:incoming` (user role). `pi.sendMessage` gives remote text **developer** role.
5. OIDC/GitHub for humans, a key per device, signed envelopes, no refresh tokens, sockets that close on revocation rather than expiry.
6. Start relay-readable and self-hosted; per-project E2EE is a later opt-in.

## Threat model

**Assets:** shell, repository and push credentials, other local secrets, source and thread content, mesh keys, model spend, work metadata (names, repos, clients).
**Actors:** outsider, compromised teammate device, malicious member, curious or hostile relay operator, honest agent carrying an injection, API-key thief, departed employee.

```mermaid
flowchart LR
  subgraph B["Sender machine: untrusted to Alice"]
    BA[Bob's agent + plugin]
  end
  subgraph R["Relay host: routes, authorizes, reads content"]
    RS[relay + SQLite + console]
  end
  subgraph A["Alice's machine"]
    P[plugin: verify, hold, gate] -->|trust boundary| M[model context] --> T[shell, files, credentials]
  end
  BA -->|WSS| RS -->|WSS| P
  IdP[OIDC / GitHub] --> RS
  H[browser] --> RS
  M --> LLM[model provider: sees plaintext]
```

### Ranked risks

| # | Risk | Mitigation | Residual |
|---|---|---|---|
| 1 | Cross-person injection executes on the recipient | hold; taint states; tool gate [M] | human approves a bad call |
| 2 | Exfiltration by reply, URL, subagent, local peer | tracked-only reads; egress blocked; outbound scan [M] | transformed secrets; repo content reaches thread readers |
| 3 | Stolen device key or compromised teammate | revoke [M]; signatures [T]; recipient gate [M] | plausible messages until noticed |
| 4 | Persistence into files, memory, config | no unattended writes; protect `.git`, `.omp` [M] | approved edits run later |
| 5 | Paths, client names, secrets leak out | publish allowlist; scanning [M] | whatever someone types |
| 6 | Operator reads or forges | self-host [M]; signatures [T]; sealed projects [L] | metadata always visible |
| 7 | Wake loops, spam, token burn | budgets both ends [M] | abuse up to budget |
| 8 | Departed employee | deactivate [M]; IdP recheck [T]; SCIM [L] | window before deactivation |
| 9 | Stolen API key | narrow scope, no wake, expiry [T] | reads and posts until revoked |
| 10 | Hostile content attacks the console (XSS, CSRF) | no raw HTML or remote images, CSP, SameSite, re-auth to mint [M] | browser and dependency flaws |
| 11 | Enrollment phishing | member-initiated single-use code; notification [M] | member talked into sharing it |

For row 10 reuse omp-cloud's rendering (`cloud:docs/security.md:20`).

## Prompt injection across people

### Evidence

- OWASP [ASI07](https://genai.owasp.org/agentic-applications-2026/asi07-insecure-inter-agent-communication/) asks for per-agent authentication, signatures, anti-replay and typed schemas; [LLM01](https://genai.owasp.org/llmrisk/llm01-prompt-injection/) says fool-proof prevention is unclear and prescribes least privilege and human approval.
- Injections [spread from agent to agent](https://arxiv.org/abs/2410.07283), including [against current models](https://openai.com/safety-alignment/misalignment-reports/self-replicating-prompt-injections-exist/). Adaptive attacks [broke 12 defenses, mostly above 90%](https://www.usenix.org/system/files/usenixsecurity26-nasr.pdf): framing and filters are not boundaries.
- Architectural answers: [CaMeL](https://arxiv.org/abs/2503.18813), [design patterns](https://arxiv.org/abs/2506.08837) such as dual-LLM, and Meta's [Rule of Two](https://ai.meta.com/blog/practical-ai-agent-security/): unsupervised, do not combine untrusted input, sensitive access and state change or external communication.
- Claude Code's [cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging) never treats a peer message as consent, can hold or refuse it, and keeps the receiver's prompts.

### What omp can and cannot enforce

| Fact | Consequence |
|---|---|
| Default approval mode is `yolo` (`omp:docs/approval-mode.md:29`) | usually nothing asks |
| `tool_call` can block; errors and timeouts block; the timeout pauses during dialogs (`omp:docs/extensions.md:1726`) | a fail-closed allowlist with confirmation is possible |
| Its result has no "prompt" option (`omp:docs/hooks.md:152`) | plugin draws the dialog; headless blocks |
| Eval browser/computer helpers bypass it (`omp:docs/hooks.md:167-170`) | block `eval` |
| Subagents run headless in `yolo` (`omp:docs/approval-mode.md:221`) | block `task` |
| IRC records become user-role turns (`omp:CA/session/messages.ts:1308-1333`), harness tags escaped (`omp:CA/session/irc-bridge.ts:274`) | use this path; its template has no untrusted warning (`omp:CA/prompts/system/irc-incoming.md`) |
| Other custom messages become developer role (`omp:packages/agent/src/compaction/messages.ts:241-255`) | no remote text in `pi.sendMessage` |
| A busy session takes IRC mid-turn (`omp:CA/session/irc-bridge.ts:319`) | per-turn policy is insufficient |
| Secret placeholders are restored in tool arguments (`omp:docs/secrets.md:32`); no scanning by default (`:7`) | the plugin must scan outbound itself |
| Extensions can answer approvals (`omp:docs/extensions.md:472`) | mesh never calls `resolveToolApproval` |

The native path needs the session's internal `deliverIrcMessage` (`cloud:plugin/src/cloud-agents.ts:1193`). The public fallback, `sendUserMessage` with `attribution: "agent"` (`omp:docs/extensions.md:423-431`), requires the plugin to escape harness tags.

### Containment

**Receive levels** are set by the recipient per thread, stored locally, changed only by slash command. **[M]**

| Level | Behaviour | Default for |
|---|---|---|
| `refuse` | dropped | non-members, muted |
| `hold` | human sees a card; accept injects | other members, service keys |
| `consult` | injected when idle, may wake | own other devices |

No level lets a remote-started turn write or execute.

```mermaid
stateDiagram-v2
  [*] --> clean
  clean --> remote: consult delivery
  clean --> attended: human accepts held message
  remote --> attended: human input
  attended --> remote: consult delivery while idle
  remote --> clean: new session
  attended --> clean: new session or rewind past remote entries
```

Set state before delivery and persist it as a session entry, so it survives resume and compaction (summaries carry the text). Do not inject into a running turn unless it is waiting on that peer. **[M]**

| Tools [M] | `remote` | `attended` (tainted) |
|---|---|---|
| Plugin read/grep/diff over git-tracked HEAD | allow | allow |
| Plugin reply to the originating thread | scanned, budgeted | scanned |
| Built-in `read`/`grep`/`glob` | block | local allow; URL, SSH confirm |
| Worktree `edit`/`write`, except `.git`, `.omp`, agent config | block | allow |
| `bash`, `eval`, web, browser, computer, GitHub, MCP, LSP writes, debug, `write agent://`, outside writes | block | confirm, else block |
| `task`, memory, skill tools | block | block |
| Unlisted | block | confirm |

The plugin ships its own readers because built-in selectors and URL forms are too broad to police. The confirmation shows the exact call and tainting senders, with no "allow for session".

**Budgets** (defaults) **[M]**:

- Recipient: 10 wakes/10 min per sending **member** (instances are free to spawn), 30/hour total, reset by local human input. The local mesh allows 20/10 min per pid (`omp:CA/irc/mesh-link.ts:31-70`).
- Recipient: 20 tool calls per `remote` turn.
- Relay: 32 KiB bodies (as `cloud:docs/security.md:38`); after 4 agent messages without a human one, hold; deduplicate envelope ids.
- Messages older than 10 min never wake.

**Structured over prose [M].** "Who else is on issue 3" and claims are typed relay data, needing no inbound free text. Limit length and characters of every sender-influenced string; the IRC template does not escape `from`.

**Prompt-only, never counted as a control:** an untrusted-content banner with the verified sender [M]; a classifier flag on cards [L]. A no-tools quarantine model emitting typed fields is worth trying [L]. Full CaMeL does not fit omp's agent loop [INFERENCE].

`remote` still combines untrusted input, repository access and a reply channel. That is acceptable only if thread readers may read the repository anyway: require GitHub read access to join a project. **[T]**

## Identity

**Humans.** GitHub OAuth [M]: GitHub [issues no ID tokens](https://docs.github.com/en/apps/github-authentication-discovery-endpoints), so key on the numeric user id. Generic OIDC with PKCE, keyed on `(iss, sub)` [T].

**Device enrollment:**

| Method | Trade-off |
|---|---|
| omp-cloud pairing: one-time code, pinned TLS, approval on the server (`cloud:docs/pairing.md:9-11`) | proven, but assumes one owner at the server |
| [Device flow](https://www.rfc-editor.org/rfc/rfc8628) | headless-friendly; remote phishing (§5.4), and [RFC 10027](https://www.rfc-editor.org/rfc/rfc10027) warns against unmitigated cross-device flows |
| mTLS | strong binding; certificate operations and proxy termination |

**Choose:** a signed-in member creates a single-use 10-minute code in the console and runs `/mesh connect <code>`; the plugin generates an Ed25519 key locally (0600) and registers the public half; the member is notified and can revoke. [M] Loopback-browser login [L].

**Instances** use an ephemeral per-process key certified by the device key [T]. **CI** uses API keys [T]; GitHub Actions workload identity later [L].

**Recipient-verifiable sender:**

1. [M] The relay stamps identity from the authenticated socket, ignoring client claims. Recipients trust the relay.
2. [T] The sender signs the exact bytes of `{id, project, thread, audience, created_at, ttl, reply_to, body}`. The recipient verifies certificate chain, signature, audience and replay, pins device keys per member on first use and warns on new ones.
3. [L] Existing devices cross-sign new ones, or key transparency. Until then a hostile relay can introduce a fake device.

A signature proves a key, not a person or an uncompromised agent. Label only web-console messages **human**: a plugin cannot prove someone typed. [M]

## Token lifecycle

No routine prompts. The device key is the long-lived credential, so parallel omp processes have no rotating refresh token to race on; [RFC 9700 §2.2.2](https://www.rfc-editor.org/rfc/rfc9700) accepts sender-constraint instead of rotation.

| Credential | Lifetime (default) | Renewal |
|---|---|---|
| Device registration | suspended after 30 days unused or without member sign-in | any console sign-in re-attests all devices; warn 7 days ahead |
| Instance certificate | 24 h | locally at 12 h |
| HTTP token, key-bound | 1 h | signed request at half life |
| WebSocket | connection life | never disconnected for expiry |
| Console session | 12 h idle, 7 days absolute | interactive |

- **Possession [M]:** the relay sends a nonce; the client signs `{nonce, relay origin, device id}` (plus instance key [T]). No tokens in URLs. [DPoP](https://www.rfc-editor.org/rfc/rfc9449) fits the HTTP API but defines no per-frame socket proof; mTLS complicates proxying.
- **Live socket [M]:** authorize every frame against current membership and revocation; renew certificates in-band.
- **Revocation:** close sockets and reject tokens at once, target under 1 s on one node, as omp-cloud does (`cloud:docs/pairing.md:22`) [M]. IdP-side removal needs hourly membership checks [T], then SCIM or back-channel logout [L].
- **Laptop resume [M]:** reconnect and new challenge, silently. A suspended device gets one "sign in" notice; local omp keeps working.
- **Clock skew [M]:** relay time rules. Expiry travels as `expires_in`; connect uses a nonce; signed `created_at` allows ±5 min against the offset learned at connect.

## API keys [T]

- `ompm_sk_<10 base62 id>_<43 base62 secret><6 base62 CRC32>`, pattern `ompm_sk_[0-9A-Za-z]{10}_[0-9A-Za-z]{49}`; prefix and checksum as in [GitHub's design](https://github.blog/engineering/platform-security/behind-githubs-new-authentication-token-formats/).
- Store id plus SHA-256; a fast approved hash suffices above 112 bits ([NIST SP 800-63B-4](https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-63b-4.pdf)). Show once.
- One project, one service identity; scopes `presence:read`, `thread:read`, `thread:post`. No wake, claim, invite or admin.
- Expiry 90 days default, 365 max. Two active keys during rotation; old one ends after 24 h (max 7 days). Record last-used time and IP.
- Publish the pattern for organization secret-scanning custom patterns. GitHub's [partner program](https://docs.github.com/en/code-security/secret-scanning/secret-scanning-partnership-program/secret-scanning-partner-program) expects a provider alert endpoint, awkward for self-hosted relays.

## E2EE versus readable content

| | Relay-readable | Per-project sealed | All E2EE |
|---|---|---|---|
| Operator sees | bodies and all metadata | bodies of open projects; metadata of sealed | metadata only |
| Server search, console threads | yes | open projects | no |
| Metrics | full | volume and latency everywhere | volume and latency |
| New devices, members, CI | simple | key distribution in sealed | key distribution everywhere |

[MLS](https://www.rfc-editor.org/rfc/rfc9750) gives forward secrecy and post-compromise security, but needs an authentication service whose compromise permits impersonation, ordered commits, and every device as a client; new devices get no history. Here CI keys would be members, and a console would need keys in a browser served by the excluded operator. Model providers see plaintext anyway.

- **Phase 0 [M]:** TLS, encrypted disk. Operator reads everything and can forge.
- **Phase 1 [T]:** signed envelopes; bodies encrypted with a key outside the database (protects stolen backups only); admin reads audited. Operator reads everything and cannot forge from pinned devices, but can drop, delay or add devices.
- **Phase 2 [L]:** sealed projects. Operator sees ids, membership, subjects, sizes, timing, receipts and presence, not bodies. Reserve `enc`/`key_id` fields now; compare MLS with per-thread keys wrapped to devices.

## Data minimization

The local roster carries project path, session file and id, `cwd`, subagent session files and title (`omp:CA/irc/mesh-protocol.ts:31-50`). Forward none of it wholesale. **[M]**

| Presence | Fields |
|---|---|
| Default | member, chosen device label (not hostname), opaque instance id, status, project id, joined thread, receive level, version |
| Opt-in | title, branch, model, repo-relative claimed paths, activity line |
| Never | cwd, absolute paths, session file or id, pid, hostname, OS user, environment, prompts, transcript, tool arguments, subagents |

A git remote mapped to no project publishes nothing.

**Outbound [M]:** scan final bytes in the send path, `write agent://` included, for known token formats, PEM blocks, values of secret-named environment variables, mesh credentials and home paths. Secrets block the send; paths are rewritten repo-relative. No attachments. Relay-side second pass [T].

**Retention** (defaults): bodies 90 days per project [T]; undelivered expire in 7 days [M]; presence keeps last-seen only; content-free metrics 13 months; audit 1 year. Author deletion leaves a tombstone; project deletion is hard; backups age out. Delivered copies cannot be recalled.

**Audit [M]:** time, actor, action, target, outcome, IP, envelope id and body hash, receipts; enrollment, revocation, membership and key changes; admin reads and exports. No bodies. Plugin-reported blocks and confirmations are marked self-reported. Hash-chain [T]; anchor the head in external write-once storage [L], else an operator can rewrite the chain.

## Authorization matrix

Org owners read or message only in projects they have joined (audited). An agent gets at most its member's rights in the current project. Member/admin rows [M]; guest, service key [T].

| Action | Org owner | Project admin | Member | Guest | Service key | Member's agent |
|---|---|---|---|---|---|---|
| Discover | org | project | project | thread | scope | project |
| Message | joined | yes | yes | thread | scope, held | budgeted |
| Request wake | joined | yes | yes | no | no | yes |
| Read thread | joined | project | project | thread | scope | joined threads |
| Claim | joined | yes, may release | own | no | no | own, expiring |
| Invite | yes | project | no | no | no | no |
| Mint key | yes | project | no | no | no | no |
| View audit | org | project | own actions | own | no | no |
| Export | audited | project, audited | own messages | no | no | no |

Requesting a wake grants nothing; the recipient's level decides. No role approves tools, pushes, merges or policy. The relay holds no repository write credential.

## Not protected

- A persuaded human approving a harmful call, or tainted edits executed by a later test run.
- Bad content within allowed behaviour: false status, poor review verdicts, social engineering.
- Endpoint malware, another omp extension, or any same-user process using the device key.
- A hostile operator reading (phases 0-1), substituting keys or withholding messages.
- Model-provider visibility, traffic analysis, recall of delivered content.
- Injection from outside the mesh: repo files, issue text, a teammate's branch.
- Sessions without the plugin.
- [INFERENCE; verify before T] Provider-hosted tools and background memory pipelines may skip `tool_call`, letting tainted text reach the network or memory.

## Challenges to the strawman

1. A tighter policy for "a turn started by a remote message" is insufficient: text persists and arrives mid-turn. Taint the session.
2. "Can never approve a tool call" is weak under `yolo`. Guarantee instead that remote-only turns cannot call non-allowlisted tools.
3. "As natively as possible" is constrained: `irc:incoming`, never a generic custom message.
4. Relay-stamped identity is MVP only; team use needs signatures.
5. `queued-for-human` is the normal cross-member receipt. Workflows must not assume a wake.
6. A terminal message cannot be certified as human.

## Open questions

| Question | Recommended default |
|---|---|
| Own devices auto-`consult`? | yes, same gate |
| Confirm every exec after taint? | yes; a new session is the escape; revisit with usage |
| Project membership requires repo read access? | yes; guests stay thread-only |
| Content retention? | 90 days |
| May project admins read all project threads? | yes, audited and disclosed |
