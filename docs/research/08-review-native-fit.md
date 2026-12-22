> Design review of 2026-12-22, before phase 1. Evidence, not the design: [phase 1](../phase-1.md) and [decisions](../decisions.md) win where they differ.

**Verdict:** the plan follows omp well at the registry and stand-in layer. It departs from omp in how waiting, replies, receipts and queue loss work. I read source and ran nothing; items marked [probe] need a test before you rely on them. `S/` = `pi-coding-agent/src/`.

## Findings

**1. High: the hold misses omp's own URLs.**
- **Breaks:** on Alice's personal relay, `read pr://other-org/private/12` loads a private diff. It is neither a file path nor `bash` text, so nothing holds and the next send leaks it.
- **Evidence:** `S/internal-urls/issue-pr-protocol.ts:9-22`. The router also serves `ssh`, `vault`, `memory`, `mr` and `mcp` (`router.ts:105-127`). The docs cover only `session://` and `history://`.
- **Change (`hold.ts`):** classify targets with `InternalUrlRouter.instance()` `normalize`, `split` and `spec`.
  - `pr`, `issue` and `mr` go through the same owner check as a git remote.
  - `ssh`, `vault`, `memory`, `mcp` and unknown schemes hold.
  - The `bash` and `eval` scan uses the same list.
  - `internal-urls/*` is exported, so by the build script a compiled omp serves it [probe].

**2. High: an accepted message can vanish while the socket stays up.**
- **Breaks:** Bob's session is busy, a message is queued, and he rewinds. omp drops the queue. The plan resends only after a reconnect, so the message is stuck.
- **Evidence:** rewind clears the queue (`S/session/agent-session.ts:15192`). `/clear` drops waiting wakes (`:9200`). A late write is skipped after an abort (`:5885`).
- **Change (`inbound.ts`):** keep a list of unrecorded ids. Use `message_end` (`customType: "irc:incoming"`, `details.id`) as the trigger, then confirm in `getEntries()`. On `agent_end`, `session_clear`, `session_tree` and `session_branch`, redeliver any id that is neither recorded nor queued (`hasQueuedIrcFrom`).

**3. High: "recorded" is not "on disk".**
- **Breaks:** a message wakes a new conversation, the model call fails, and omp exits. The relay was told `woken`, but no file exists.
- **Evidence:** a session file is written only once there is an assistant message (`S/session/session-manager.ts:4368-4375`).
- **Change (Delivery rule 3):** `await ctx.sessionManager.ensureOnDisk()` before `ack`. The read-only manager exposes it (`:1064`).

**4. High: `wait` breaks for `bob@web-app`.**
- **Breaks:** Alice's agent asks `bob@web-app` and the answer comes from `bob@laptop`. omp tracks questions by exact address, so the first stand-in stays "busy" and a second `wait` blocks on an answered question.
- **Evidence:** `S/irc/bus.ts:293-307`, `S/tools/wait.ts:191-211`. omp's `write` has no reply field (`S/internal-urls/agent-protocol.ts:453-474`), so nothing in the plan fills `reply_to`.
- **Change:**
  - `peers.ts` sets `reply_to` to the last unanswered question from that address.
  - An inbound `reply_to` clears the stand-in that was asked, whichever address answers.
  - Pass `replyTo` and `progress` to `deliverIrcMessage`; omp renders both. Progress does not clear the question.

**5. High: the "Stored for bob" text cannot reach the model as planned.**
- **Breaks:** a stand-in that accepts always yields `Delivered to bob@web-app.` Only a throw carries custom text, and it reads as `Failed:`, which invites a resend.
- **Evidence:** `S/irc/messaging.ts:97-111`.
- **Change (`peers.ts`):** rewrite the `write` result in the existing `tool_result` hook, matched on `details.message.receipts[].to`. State that `eval` and shell writes may miss the text [probe].

**6. Medium: waiting for an offline or held person should use omp's own state.**
- **Breaks:** marking an offline Bob "busy" makes `wait` block for minutes.
- **Evidence:** omp has a user-wait state (`S/registry/agent-awaits.ts:10-15`). `wait` then says to go on, and that a reply "arrives as a message" (`S/tools/wait.ts:290`). It rechecks on changes (`:727`).
- **Change (`peers.ts`):** while offline or held, call `AgentRegistry.global().awaits.hold(address, ["@user"], { interruptible: false })`. Release it on answer, expiry or unregister [probe].

**7. Medium: the `agent_start` / `turn_start` handover works, but is the wrong trigger.**
- **Breaks:**
  - Both events also fire for runs no person started, so another message's wake would release held mail.
  - Probe 19 shows the model reads it in the run's second request, after it has begun acting.
  - If the person presses Esc first, omp wakes a new run for the queued message, despite "no model starts".
- **Evidence:** `S/session/agent-session.ts:2197-2213`.
- **Change (`inbound.ts`):** hand over on `input` with source `interactive` or `rpc`, when idle.
  - omp then folds the message in ahead of the prompt (`:2374-2378`, `:12271`), so it should be in the first request [probe, including Esc].
  - Skip text starting with `/`, `!` or `$`: `input` fires before slash commands run (`input-controller.ts:1791`, `:1840`), and a delivery with no prompt starts a run after one second (`:840`).

**8. Medium: subagents can send, but answers go to the main agent.**
- **Breaks:** a subagent asks Bob and waits. The reply lands in `Main`, which never asked. Delivering to the subagent instead is worse: omp automatically sends a woken subagent's output back to the sender (`S/task/executor.ts:3910-3965`).
- **Change (`peers.ts`):** refuse unless `msg.from === "Main"`, and refuse `wakeRelay`: "Ask Main to send this." omp already limits broadcasts this way (`messaging.ts:55-59`).

**9. Medium: real secrets reach the relay.**
- **Breaks:** omp restores secret placeholders in tool arguments before the tool runs (`S/sdk.ts:4404`), so the stand-in receives the real value. Phase 1 postpones scanning, yet the relay stores bodies.
- **Change (`peers.ts`):** refuse on a hit from `detectPastedSecrets` (`S/secrets/detect.ts:59`), naming the kind, never the value. No prompt is needed.

**10. Medium: the bundling rule breaks one useful import.**
- **Breaks:** `pi-wire` is not among the packages omp serves (`S/extensibility/plugins/legacy-pi-compat.ts:880-889`), so "`@oh-my-pi/*` stays external" would fail to load it.
- **Change:** externalise only those eight packages. Bundle `pi-wire/relay-retry`: its 33 lines are the backoff `link.ts` needs. `collab/*` and `irc/*` are not served; copy their patterns.

**11. Low: the roster line gives no usable address.**
- **Evidence:** omp tells subagents the path, then lists `` `id` — name (kind, status): activity `` (`prompts/system/subagent-system-prompt.md:36-40`).
- **Change (`roster.ts`):** ``Message via `write` to `agent://<id>`: `bob@web-app` — bob (2 agents, 1 busy): issue 3``. Return one current line from `before_agent_start` only when it changed, so several changes do not queue several lines.

**12. Low: limits ignore an attending person.**
- **Evidence:** omp resets a peer's budget when the user types, if it messaged that peer recently (`S/irc/mesh-link.ts:60-69`).
- **Change (Limits):** do the same for the 6-per-10-minutes limit. Keep the hourly cap absolute.

## Keep

1. `parked`, `sessionFile: null`, and refusing broadcasts.
2. The stand-in as the single send gate: every probed route ends there.
3. Inbound only through `deliverIrcMessage`, never `pi.sendMessage`.
4. Recipient-side budgets, as omp's own mesh does.
5. Acknowledging from the session record rather than omp's receipt, strengthened by findings 2 and 3.