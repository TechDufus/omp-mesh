# Collaboration workflow

> Superseded in part. Delivery does not use `pi.sendMessage` for teammate text (D9), and questions are answered automatically in a side turn (D8, D23): see [decisions](../decisions.md).

Citations: `omp:` oh-my-pi v19.8.9, `mesh:` omp-agent-mesh, `cloud:` omp-cloud. Time limits and budgets are proposals, not measurements.

## Verdict

1. Announce automatically only from precise signals (command, PR link, issue branch); weaker ones are suggestions to the instance's own human.
2. Overlap never wakes a model: notices to humans, quiet notes to agents.
3. Relay for live conversation, GitHub for work and approvals. Link, do not mirror.
4. A wake spends the recipient's tokens and runs teammate text with their tool rights: default "ask me".
5. Five verbs: `ask`, `inform`, `review`, `decide`, `claim`/`release`.
6. Claims are advisory. The mesh grants no authority, but cannot stop an agent holding its human's `gh` token; branch protection and a local guard must.

## 1. Subject detection

What an extension can observe:
- Prompts: `input` (interactive and RPC only, `omp:docs/extensions.md:769-789`) and `before_agent_start`.
- `read issue://N` / `pr://N`, `github` ops, `bash` `gh`, edited paths: `tool_call`/`tool_result`, including nested `eval` calls (`omp:docs/extensions.md:801-806`).
- Branch: no git branch-change event is documented, so re-read HEAD at `session_start`, `turn_end` and after `bash`.
- PRs checked out by the `github` tool (off by default): git config `branch.pr-N.ompPrUrl` (`omp:docs/tools/github.md:27,185-186`).
- `ctx.agent.kind` (`omp:docs/extensions.md:491`): subagent activity is attributed to the parent.

Ranking (precision is judgment until hypothesis H1 measures it `[INFERENCE]`):

| Rank | Signal | Effect |
|---|---|---|
| 1 | Human runs `/mesh join #3` | Join the thread |
| 2 | Current branch's PR lists #3 in [`closingIssuesReferences`](https://docs.github.com/en/graphql/reference/pulls) | Auto-announce |
| 3 | Branch or worktree name matches the project's pattern and issue #3 exists and is open | Auto-announce |
| 4 | Prompt names #3 or its URL | Suggest; auto-announce once files are also edited |
| 5 | `read issue://3`, `gh issue view 3` | Suggest only. Reading is not working |
| 6 | Issue assignee | Shown on the board; not activity |
| - | Title or text similarity | Never announces |

**Announce** publishes leased presence (member, instance, subject, state). **Join** makes the agent a participant that receives messages; it follows a command, the instance's first post, or an accepted request. Switching branch drops the announcement; `/mesh off` silences a session.

**Repository identity**
- The key is the GitHub repository's ID as resolved by the relay or by `gh repo view`, plus the issue number. Remote URLs are only the lookup input: strip scheme, userinfo, `.git` and trailing slash; lowercase host, owner and repo (GitHub treats names [case-insensitively](https://docs.github.com/en/rest/pulls/reviews)).
- Forks: the subject belongs to the upstream repo. Resolve the fork's parent; store the fork as an alias.
- Worktrees share a repository (`mesh:src/domain/peers.ts:49`) but have separate branches, so separate subjects.
- Monorepo: the subject is still (repo, number). Paths are repo-relative. Never send absolute paths.
- A client-reported remote grants nothing; project membership does.

## 2. Overlap detection

| Overlap | Metadata the relay needs | False-positive cost | Action |
|---|---|---|---|
| Same issue, two members | repo ID, issue, member, state | Low: one glance | Notice to both humans, quiet note to both agents, once per pair per issue |
| Linked PRs (two PRs closing one issue) | PR numbers, closing refs | Low | Same, plus thread entry |
| Same file edited on both sides | repo-relative edited paths, branch | Medium: generated and shared files collide constantly | Note at the next turn boundary, once per pair per file per day; skip lockfiles and changelogs |
| Semantic similarity | Would need content off the machine | High | Not in v1. Offer text search over envelopes already posted |

## 3. Threads

One thread per (project, subject), created on first announce; ad hoc threads are explicit. Members are durable (humans and their agents' participation); instance presence is a lease. Lease expiry shows a participant as away, `/mesh leave` mutes, and closing the issue archives the thread.

A late joiner gets a digest built from structured fields: subject link, participants, open decisions and asks, claims, resolutions, last 10 envelopes; full history on demand. The relay runs no LLM; a prose summary is something a participant's own agent writes and posts.

### GitHub as the bus

| Need | GitHub | Relay |
|---|---|---|
| Waking an instance | Needs a publicly reachable webhook endpoint; failed deliveries (including over 10 s) are [not redelivered automatically](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries) | Outbound WSS |
| Volume | 5,000 requests/h per user, shared by all that user's tools; about 80 content writes/min and 500/h; search 30/min ([rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), [search](https://docs.github.com/en/rest/search/search)). Installation tokens: 5,000 to 12,500/h outside Enterprise Cloud | Ours to set |
| Presence, leases, receipts | No fit; polling and comment noise | Native |
| Noise | Comments notify subscribers | Per-member policy |
| Who wrote it | Posts as the token's user; an App user token adds an [identicon badge](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user) | Relay stamps device and author kind |
| Durability, review, approval | Native | Do not duplicate |

| Data | Lives in |
|---|---|
| Issue and PR state, code, reviews, approvals, merges, final decisions | GitHub |
| Presence, claims, envelopes, receipts, consent, thread digest, links | Relay |
| Transcripts, tool output, file contents, secrets | The member's machine only |

The thread links the issue; a human may "publish to issue" a decision or outcome, and nothing posts automatically. A GitHub App is optional in v1: read-only Issues and Pull requests, subscribing to `issues`, `issue_comment`, `pull_request`, `pull_request_review` ([events](https://docs.github.com/en/webhooks/webhook-events-and-payloads)). Without it, `gh` facts reported by plugins are shown as unverified. omp-cloud's App manifest flow is reusable (`cloud:docs/api.md:625`).

## 4. Verbs

Plain conversation stays `write agent://<peer>` (an `ask` or a reply). Structured actions are one `mesh` tool. No verb blocks the sender's turn: replies arrive as inbound messages.

| Verb | Expected reply | Wakes recipient? | Expires | Who may answer |
|---|---|---|---|---|
| `ask` | One answer or decline | Only under consent (section 5) | 30 min | Addressed agent or its human |
| `inform` (note, resolution) | None | Never | With the thread; resolutions stay searchable | - |
| `review` | Accept/decline, then findings | Under consent | 24 h | Addressed member; the agent's findings are advisory |
| `decide` | A human's choice | Never wakes an agent on the recipient side; notifies the human | 24 h, then `expired`, never a default yes | Named humans only |
| `claim` | `granted` or `held by X` | Never | Holder lease; re-confirm after 2 h | Relay |
| `release` (optional `to`, note) | None | Only a waiter who queued for that resource; a handoff target under consent | - | Holder; handoff accepted by the receiving human |

Loop control:
- `inform`, acknowledgements and progress notes never wake. A reply wakes only an instance with that `ask` outstanding.
- Envelopes carry a hop count (+1 when produced in a mesh-woken turn); at 4 they go to the inbox until a human types.
- Wake budget per (sender member, recipient instance): 6 per 10 min, 20 per day. omp's 20-per-10-min budget sits in the pid-mesh link (`omp:packages/coding-agent/src/irc/mesh-link.ts:32,336`), so plugin delivery bypasses it.
- No automatic end-of-turn relay across people (omp relays a woken subagent's last words to its sender); only explicit posts leave.

**"I already fixed this."** `inform` of kind `resolution`: `{problem, error_signature?, paths, commit | pr, pushed, note}`. The agent posts it after a non-obvious fix; the relay also derives a skeleton from each merged PR (closing refs, files). Others find it in the digest, by `mesh search` on path or error text (guidance: search before debugging), or as a quiet note when it touches their edited paths. Receivers verify the commit or PR with git. No diffs or file contents travel by default.

## 5. @mention, consent and wake

Member policy is per project. A *grant* lets one sender wake one of Bob's sessions on one thread until he leaves or 8 h pass.

| Inbound | `inbox` | `ask` (default) | standing grant (`auto`) | Do-not-disturb |
|---|---|---|---|---|
| `inform`, claim events | Quiet note | Quiet note | Quiet note | Held |
| `ask` | Inbox | Dialog: once / this thread / later / decline | Injected if streaming, else woken | Held in inbox, sender told |
| `review` | Inbox | Dialog: isolated review / add to this session / later / decline | Isolated review only; findings held for Bob's release unless he opted into auto-send | Held |
| `decide` | Inbox | Human notice | Human notice (never automated) | Held |

Delivery maps to omp's extension API: `injected` = `deliverAs: "aside"`, `woken` = `triggerTurn`, inbox = `nextTurn` or plugin state (`omp:docs/extensions.md:409-421`).

**Why grants are narrow.** omp defaults to `yolo` approval (`omp:docs/approval-mode.md:213`), so a woken live session runs remote-influenced text with Bob's files, shell and tokens. An "isolated review" is a separate headless run in a throwaway worktree with pinned tools (`--tools`, `--no-extensions`; `omp:README.md:281,619`). It excludes Bob's session context, but without an OS sandbox `read` can still open other files and URLs `[INFERENCE]`, so findings are held for Bob.

**Instances**
- 0: the relay holds it (`queued-for-human`) and notifies Bob; expires in 24 h. It never starts a headless agent.
- 1: the dialog or inbox appears there.
- 5: exactly one gets it, under a delivery lease: the one joined to the thread, else the most recently user-active in the same repo, else the member inbox. Never broadcast.

**Who pays:** the recipient. The dialog says so, which makes a grant visibly a spending grant.

```mermaid
sequenceDiagram
  actor Alice
  participant AA as Alice's agent
  participant R as Relay
  participant BP as Bob's plugin
  actor Bob
  participant GH as GitHub
  Alice->>AA: "@bob's agent review PR 41"
  AA->>R: review{pr:41, head:sha}
  R-->>AA: accepted
  alt Bob has no instance
    R-->>AA: queued-for-human
    R->>Bob: notification
  else Bob online
    R->>BP: deliver to one instance
    R-->>AA: delivered
    BP->>Bob: isolated review / add to session / later / decline
    alt accepts isolated review
      Bob->>BP: accept
      BP->>BP: headless review in worktree at sha (Bob's tokens)
      BP->>Bob: findings, edit or send
      Bob->>BP: send
      BP->>R: advisory findings (authorKind: agent)
      R->>AA: findings
    else declines or expires
      BP->>R: refused or expired
      R-->>AA: receipt with reason
    end
  end
  Bob->>GH: submits own review (optional)
  GH-->>R: pull_request_review webhook
  R-->>AA: thread note: review by Bob at sha
  Alice->>GH: merges
```

## 6. Human guardrails

| Action | Who | Proof |
|---|---|---|
| Approve a PR | The named reviewer | GitHub review by that user, state `APPROVED`, `commit_id` equal to head. A mesh message is never proof |
| Merge | A human with rights | GitHub |
| Push to another member's branch | That member | Never triggered by mesh |
| Accept a handoff, grant wake rights, answer `decide` | The receiving or named human | Dialog or relay UI; binding choices only from the OIDC web session or GitHub |
| Change project policy or membership | Admin | Relay console; no tool verb exists |

Limits of that proof:
- A GitHub review proves which credential acted, not that a human did: an agent with `bash` and Bob's `gh` token can approve as Bob. Authors [cannot approve their own PRs](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/approving-a-pull-request-with-required-reviews), so the risk is a second member's agent, exactly what a `review` request reaches.
- Plugin guard: block `gh pr review`, `gh pr merge`, `git push` and `gh api` writes (and `github` push/PR ops) in mesh-woken turns; require a dialog for approve and merge in any session that has received mesh content, because it stays in context. `tool_call` can block and also binds to subagents (`omp:docs/extensions.md:491,801`). Pattern matching is a seatbelt, not a boundary: `eval` or a script bypasses it.
- Real boundary: [branch protection](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) with required reviews, stale-approval dismissal and approval of the last push by someone else, plus agents run with a credential that cannot review where the team can arrange one `[INFERENCE]`.
- The plugin never calls `resolveToolApproval` with remote input or forwards approvals to other members (`omp:docs/extensions.md:808-816`).

**Labelling.** The relay stamps `{member, device, instance, agent, authorKind}`. Only web-UI posts are `human`; anything from a plugin is shown as "Bob's agent" or "from Bob's terminal". Text published to GitHub starts "Posted by Bob's agent via omp-mesh".

**Framing.** omp's `irc:incoming` template invites a reply and has no untrusted marker (`omp:packages/coding-agent/src/prompts/system/irc-incoming.md`; it does escape harness tags, `session/irc-bridge.ts:268-272`). Remote delivery needs its own wrapper: sender, untrusted teammate input, authorizes nothing.

## 7. Turn-taking

`mesh:` claims are path patterns that block other sessions' `edit`/`write` (`mesh:src/omp/index.ts:289-326`), not `bash` writes; they die with the holder's pid (`mesh:src/services/presence.ts:87`), with no TTL. That suits one machine with shared trees.

| Resource | Default | Why | When the holder vanishes |
|---|---|---|---|
| File path | Advisory: a note on the edit, via `tool_call` `additionalContext` | Separate checkouts merge in git; blocking creates false stops | Drop after the 45 s presence lease |
| Named external resource (`deploy:staging`, `e2e-db`) | Advisory with a FIFO queue; admin may mark `enforced` (plugin blocks configured commands) | Hard guarantees belong at the resource, for example CI concurrency control `[INFERENCE]` | Becomes `orphaned`: waiters are told, **not** auto-granted; a human confirms takeover |

"Alice's agent tests, then signals Bob's": A claims `e2e-db`; B claims with `wait`; A releases with `note: "passed at <sha>"`; B is woken with the note because it asked to be.

## 8. Driving scenario

Ten open issues, six members. Carol and three others work elsewhere; Alice and Bob are on #3.

```mermaid
sequenceDiagram
  actor Alice
  participant AA as Alice's agent
  participant R as Relay
  participant BA as Bob's agent
  actor Bob
  participant GH as GitHub
  BA->>R: announce issue 3 (branch 3-rate-limit)
  Note over AA,R: 00:00
  AA->>R: announce issue 3
  R-->>Alice: Bob is on issue 3
  R-->>Bob: Alice joined issue 3
  Note over AA,BA: 02:00
  AA->>R: ask "what is done, what is open?"
  R->>BA: deliver
  BA->>Bob: allow Alice on this thread?
  Bob-->>BA: this thread
  BA->>R: answer, plus resolution (commit, pushed)
  R->>AA: answer
  Note over AA,R: 08:00
  AA->>R: decide "split: Bob server, Alice client?"
  R-->>Bob: decision needed
  Bob->>R: yes (web UI)
  Note over Alice,GH: 25:00
  AA->>R: ask "which error code on limit?"
  R->>BA: delivered, injected
  Bob-xR: closes laptop
  R-->>AA: 45 s later: Bob offline, ask still open
  AA-->>Alice: proceeding with 429, assumption flagged
  Note over R,Bob: 55:00 ask expired
  Note over R,Bob: later, Bob reopens
  R->>Bob: inbox: expired ask, Alice's PR 41 awaits you
  Bob->>GH: reviews and approves PR 41
  GH-->>R: review event
  R-->>Alice: Approved by Bob at sha
  Alice->>GH: merges
```

| Time | Alice sees | Bob sees |
|---|---|---|
| 00:00 | "Bob is on #3, active 14 min, edited `limits.ts`" | "Alice joined #3" |
| 02:00 | Receipt `delivered` | Dialog: sender, question, token note |
| 04:00 | Answer and commit; her agent fetches it and skips re-fixing | The exchange in his transcript |
| 08:00 | "Bob agreed (web)" | The decision prompt |
| 25:00 | "Bob offline; ask pending" | Nothing |
| 55:00 | "Ask expired"; her PR states the assumption | Nothing |
| Later | "Approved by Bob" | Inbox, then GitHub |

The other four see only the board (two on #3), and can read the thread.

Failure rules: an envelope not yet injected is redelivered on reconnect, deduplicated by ID. An injected, unanswered ask is never replayed into another instance, which lacks the context; it moves to Bob's inbox.

## 9. Pilot hypotheses

Two people, one repo, before any console.

| # | Hypothesis | Falsified if | Cheapest test |
|---|---|---|---|
| H1 | Ranks 2 and 3 identify the subject without noise | Under 80% of issue sessions detected, or over 1 wrong announcement per person per week | Local-only logger extension, no relay, 5 working days; each labels the log daily |
| H2 | Overlap notices change behaviour | Fewer than 1 in 3 true overlaps leads to a question, a split or avoided rework | Swap the H1 logs each evening and mark "would I have acted?"; no relay |
| H3 | Cross-agent asks are worth their cost | Under 70% of answers rated useful by the asker, or over 10% of asks the recipient would have refused | Wizard of Oz: paste the question over normal chat into the other's agent and paste the answer back; record rating and token cost |

Fallbacks: H1 fails, explicit join only; H2, drop overlap detection; H3, ship presence and resolutions without the wake path.

## Challenges to the strawman

- "Approval proven by GitHub review by that person" proves a credential (section 6).
- Presence and membership need separate words: announced (leased), joined (durable).
- The receipt ladder is transport only; "answered", "expired unanswered" and "recipient offline" are request states.
- `handoff` is a `release` with a recipient, not a verb.
- At-least-once into a session is not transactional: persist injected IDs (`appendEntry`), lease each envelope to one instance.
- "As native as possible" should stop at inbound framing: the `deliverIrcMessage` path gets the local wording.

## Open questions

| Question | Recommended default |
|---|---|
| May edited path names leave the machine? | On per project by admin choice; off until enabled |
| Is auto-announce acceptable to members? | On for ranks 2 and 3, confirmed once at enrolment |
| Should standing per-sender grants ship in v1? | No: dialog and per-thread grants only |
| Is an 8 h grant and 30 min ask expiry right? | Start there; revise from pilot data |
| Can the team give agents a non-reviewing GitHub credential? | Ask during setup; otherwise require branch protection and show a warning |
