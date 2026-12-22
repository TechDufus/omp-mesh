> Design review of 2026-12-22, before phase 1. Evidence, not the design: [phase 1](../phase-1.md) and [decisions](../decisions.md) win where they differ.

I checked omp 19.8.9 by reading source and ran no probes. "phase-1" means `docs/phase-1.md`; "omp" means `pi-coding-agent/src`.

**Verdict:** "arrives once" does not hold as written. The relay reassigns messages it cannot prove unread, and the plugin's "recorded" check can pass before anything is on disk. One added handshake (`take` → `grant`), described below, fixes most of it.

# Findings

### 1. P1: Reassignment duplicates messages
**Lost ack**
1. The relay pushes M to laptop conversation A, and omp records it.
2. The relay crashes before the ack, and Bob closes the laptop.
3. Bob opens omp on his desktop. The relay "chooses again" (phase-1:104).
4. Desktop conversation B has no record of M, so it runs M again.

**Partition:** A holds M in a busy run when its socket drops. B gets M, then A's run reads it too. Deduplication only covers ids "recorded there" (phase-1:147), meaning in that one conversation.

**Change**
- `deliver` becomes only an offer. The plugin sends `take {delivery, attempt}` and may call omp only after `grant {delivery, attempt, age_s}`.
- Offers move freely. A granted message moves only on proof that it was not recorded.
- Before `take`, the plugin journals `{delivery, id, session id, file, pid, pid start}`. It adds `handed` before calling omp.
- `welcome` lists the device's unsettled grants. Any omp on that device can then settle them: if the process is dead, it checks the session file.
- **Cost:** after a grant, M waits for that device instead of following Bob. "Never two" and "always follows" cannot both hold there.

### 2. P1: "Recorded" can mean memory only
1. Bob opens a new conversation. Offline mail wakes it, and `getEntries()` shows the id, so the plugin acks.
2. omp crashes before the first assistant message. No session file exists, and M is lost.

**Evidence:** omp writes no file until an assistant message exists (`session/session-manager.ts:2223-2225, 2519-2525`). Probe 20 reads `getEntries()`, not the file (`spikes/native-refs/extension.ts:219`).

**Change:** ack only after the entry exists and `await sessionManager.ensureOnDisk()` succeeds. Extensions can call it (`session-manager.ts:1055-1064`). omp does not fsync (`:1299-1302`), so power loss remains a stated limit.

### 3. P1: Messages stick after a rewind or `/clear`
1. A is busy, and omp accepts M as `injected`.
2. Bob rewinds. omp clears its queue but keeps the session and socket (`session/agent-session.ts:15177-15192`).
3. No ack ever comes, and the relay "does not treat a slow acknowledgement as a loss" (phase-1:147).

An in-place context reset also drops messages in the idle-wake window (`:9200`). `/new` and session switches clear the queue too (`:15562`, `:17917`).

**Change:** reconcile on idle, `session_clear`, `session_tree` and `session_switch`. If M is neither queued nor recorded in the session it was handed to, send `ack released`. After a switch, check `previousSessionFile`; if it was deleted, report `unconfirmed`.

### 4. P1: One conversation opened twice fights itself
1. Two omps resume the same session, so they share an `agent_key`.
2. Each connection closes the other with 4009. Only 4003 and 4010 stop retries (phase-1:141), so they alternate forever.
3. M can reach both in-memory copies.

**Evidence:** the second process gets a new session id only at its next write (`session-manager.ts:1704-1717, 1853-1885`).

**Change**
- 4009 is not retried until a person types there.
- Grants belong to `(agent, instance)`.
- Re-read the session id before every `take`, and send a new `hello` if it changed.

### 5. P1: Restoring a backup loses and repeats messages
- **Lost:** M is accepted after the snapshot. The restore erases it, though Alice was told it was stored.
- **Repeated:** N was pending in the snapshot and delivered later. The restore sends it again, possibly to another conversation.
- Handles and revocations also roll back.

**Change**
- `backup` marks its copy `restored=1`. When `serve` sees that mark, it makes a new `epoch`, sets every open row to `unconfirmed`, and skips handle counters ahead.
- Revocations also go to a file outside the backup, reapplied at start.
- On every `hello`, the sender queries its open ids. For `unknown`, its model is told the relay has no record.

### 6. P2: A relay restart misroutes replies
1. A reply for `bob@laptop` is pending, and the relay restarts with empty presence.
2. Bob's other omp reconnects first and looks like "the person opens another" (phase-1:159).
3. It gets the reply while A is still in reconnect backoff.

**Change:** `hello` carries `opened: true` only for a newly opened conversation. Reroute only if A retired, or if A is past its grace period and an `opened` hello arrives. For 90 s after relay start, nobody counts as offline.

### 7. P2: Held mail waits in the wrong conversation
1. M for `bob@web-app` is held in idle A.
2. Bob works all day in B, and M expires unseen.

The reverse also fails: a large backlog enters one prompt with no size cap.

**Change:** a person's prompt sends `take_held {max_bytes: 65536}`. One transaction moves and grants held person-addressed mail, oldest first. Mail for an exact conversation stays there while it is online. If the grant arrives after the run ends, the plugin releases M back to `held`, so it never starts a run.

### 8. P2: The sender's model is told the wrong thing, then resends
1. The stand-in can only return success or throw. Success prints "Delivered to…".
2. Throwing "Stored for bob…" prints "Failed: … could not receive the message" as an error (`irc/messaging.ts:82-113`).
3. The model resends, and omp mints a new id (`irc/bus.ts:204`), so deduplication misses it.

**Change:** return success for every stored or unconfirmed send, and replace the text in a `tool_result` hook. I infer this works for `write`; only `read` was probed. Other routes get a typed next-turn fact.

### 9. P2: Late retries change project or look fresh
1. Alice sends to `bob@laptop`, and the socket drops before the relay sees it.
2. Her laptop sleeps for three hours, or she switches project.
3. The retry is accepted with age 0, in the new project.

**Change**
- Put `project` in `send` and in the fingerprint.
- Look up the id before resolving the address. A retry then returns the current state even if the recipient or handle changed.
- Retry only within two minutes of the first attempt, by wall clock. After that, query, and report "not sent" if unknown.

### 10. P2: Released handles misroute
1. `me@laptop` is released after seven days, and a new conversation takes it.
2. Alice resumes an old transcript and writes to `me@laptop`. The wrong conversation gets it, contrary to phase-1:106.

**Change:** never reuse a handle; keep a counter per device. Also, `write` never sets `replyTo` (`messaging.ts:68-78`). The plugin must fill `reply_to` when exactly one question from that address is open.

### 11. P2: Budgets reset with each process
Bob's three omps each allow 6 runs, and a restart clears the count.

**Change:** the relay also counts runs per recipient in the grant transaction. The plugin keeps its own check.

### 12. P2: Sleep hides a message's age
1. A gets M with `age_s: 5`, then sleeps for eight hours.
2. On waking, it starts a run before noticing the dead socket.

**Change:** use the age in `grant`. Discard a grant that arrives more than 10 s after its `take`, by wall clock. Never compare clocks between machines. The relay clock never steps backwards.

# Delivery states

A crash between commit and push is harmless: the row stays `pending`, and the retry returns `accepted, duplicate`. "Device" means any omp on the device that holds the grant.

| State | Event | Next | Caused by | Sender's model is told |
|---|---|---|---|---|
| none | valid `send` | `pending` | sender | "Sent", or "Stored for bob until T. Do not resend" |
| `pending` | eligible agent online | `offered`, attempt +1 | relay | nothing |
| `pending` | person's `take_held` | `granted` | recipient plugin | nothing |
| `pending` | member removed | `refused` | relay admin | "Not delivered: no longer on the project" |
| `pending` | `expires_at` | `expired` | relay | "Expired unread" |
| `offered` | `take` within limits | `granted` | that instance | nothing |
| `offered` | over a limit, or `ack held` | `held` | relay or that plugin | "Held until bob's next prompt. Do not resend" |
| `offered` | no `take` in 10 s, socket lost, retire, project switch | `pending` | relay | nothing |
| `offered` | failed recipient check, member removed | `refused` | plugin or admin | reason |
| `offered` | `expires_at` | `expired` | relay | "Expired unread" |
| `held` | `take_held` | `granted` | recipient plugin, after a person types | nothing |
| `held` | its agent retires, switches project or goes offline | `held`, no agent | relay | nothing |
| `held` | member removed | `refused` | relay admin | reason |
| `held` | `expires_at` | `expired` | relay | "Expired; bob did not take it" |
| `granted` | entry on disk | `recorded` | that instance or device | "Delivered" |
| `granted` | proven not recorded | `pending`, or `held` if it came from there | that instance or device | nothing |
| `granted` | socket lost, retire without settling | `unsure` | relay | "May have arrived; checking. Do not resend" |
| `granted` | `expires_at` + 1 h, device revoked | `unconfirmed` | relay | "May or may not have been read" |
| `unsure` | entry on disk | `recorded` | device | "Delivered" |
| `unsure` | same process reconnects, M still queued | `granted` | that instance | nothing |
| `unsure` | process dead and id absent, or never handed | `pending` or `held` | device | nothing |
| `unsure` | `expires_at`, device revoked | `unconfirmed` | relay | "May or may not have been read" |
| `unconfirmed` | late proof of recording | `recorded` | device | "Delivered after all" |
| any open state | database restored | `unconfirmed` | relay | "Relay was restored; may or may not have been read" |
| `recorded`, `refused`, `expired`, `unconfirmed` | 30-day retention | deleted | relay | nothing |

- A return to `pending` after `expires_at` becomes `expired` in the same transaction.
- A project switch leaves `granted` alone, because the message is already in that conversation. Unread mail stays with its original project.
- `held`, `refused`, `expired` and `unconfirmed` clear the stand-in's "busy" flag, so `wait` cannot hang.

# SQLite

The research schema's `UNIQUE(envelope_id, recipient_type, recipient_id)` allows a second row after reassignment. Use one row per envelope:

```sql
CREATE TABLE meta(epoch TEXT NOT NULL, restored INTEGER NOT NULL, clock INTEGER NOT NULL) STRICT;
-- devices: + next_handle INTEGER NOT NULL
-- agents:  + handle TEXT NOT NULL UNIQUE, retired_at INTEGER, last_seen_at INTEGER; rows never deleted
-- envelopes: id PRIMARY KEY, from_member, from_agent, project_id, to_text, fingerprint,
--            body, reply_to, hops, accepted_at, expires_at
CREATE TABLE deliveries(
  envelope_id TEXT PRIMARY KEY REFERENCES envelopes ON DELETE CASCADE,
  to_member   TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  want_agent  TEXT,                       -- set for bob@laptop, null for bob@web-app
  agent_id    TEXT, device_id TEXT, instance TEXT,
  attempt     INTEGER NOT NULL DEFAULT 0,
  state       TEXT NOT NULL CHECK(state IN('pending','offered','held','granted','unsure',
                                           'recorded','refused','expired','unconfirmed')),
  was_held    INTEGER NOT NULL DEFAULT 0,
  reason      TEXT,
  run_at      INTEGER,                    -- kept after a release
  deadline    INTEGER,                    -- offer timeout, or the granted limit
  expires_at  INTEGER NOT NULL,
  CHECK(state NOT IN('offered','granted','unsure') OR
        (agent_id IS NOT NULL AND device_id IS NOT NULL AND instance IS NOT NULL))
) STRICT;
CREATE INDEX deliveries_open ON deliveries(to_member, project_id, state)
  WHERE state IN('pending','offered','held','granted','unsure');
CREATE INDEX deliveries_runs ON deliveries(to_member, run_at) WHERE run_at IS NOT NULL;
```

Each transaction is `BEGIN IMMEDIATE`, and frames are sent only after commit:

1. **Accept.** Look up the id first. Same sender and fingerprint returns the current state; anything else is `id_conflict`. Otherwise resolve the address and insert both rows.
2. **Offer.** Choose the agent and update `WHERE state='pending' AND expires_at > :now`, setting `attempt = attempt + 1`. Two omps opening together serialize here, and only one update matches.
3. **Take.** Zero rows means `held` if over a limit, otherwise `gone`:

```sql
UPDATE deliveries SET state='granted', deadline=expires_at+3600000,
       run_at=CASE WHEN :run THEN :now ELSE run_at END
WHERE envelope_id=:id AND attempt=:attempt AND agent_id=:agent AND instance=:instance
  AND state='offered' AND expires_at>:now
  AND (:run=0 OR (
    (SELECT hops<=4 AND accepted_at>:now-600000 FROM envelopes WHERE id=:id)
    AND (SELECT count(*) FROM deliveries WHERE to_member=:me AND run_at>:now-3600000)<30
    AND (SELECT count(*) FROM deliveries d JOIN envelopes e ON e.id=d.envelope_id
         WHERE d.to_member=:me AND e.from_member=:from AND d.run_at>:now-600000)<6))
RETURNING envelope_id;
```

4. **Take held.** Select unexpired `held` and `pending` rows for this member and project where `want_agent` is null, this agent, or an ended conversation. Go oldest first up to `max_bytes`. Set agent, device, instance, `was_held=1`, `attempt+1` and `granted`.
5. **Settle.** Update `WHERE attempt=:attempt AND device_id=:device AND state IN('granted','unsure')`. `recorded` is also accepted from `unconfirmed`. A stale attempt changes nothing.
6. **Disconnect.** For that instance: `offered` → `pending`, `granted` → `unsure`. At relay start, do this for every instance.
7. **Sweep.** Apply `deadline` and `expires_at` as in the table.

New frames: `take`, `take_held`, `grant`, `gone`, `query {ids}`. `ack` states become `held`, `recorded`, `released`, `queued` and `refused`. When a newer connection replaces an old one, discard the old one's remaining frames before answering `query`.

# Keep these

1. Commit, then `accepted`, then push, with the database as the queue.
2. Acknowledging only what omp recorded, not its `injected` receipt.
3. Person addresses resolved by the relay in one transaction.
4. "Not sent" at once when the relay is down, with no hidden outbox.
5. Old mail never starts a run, and the recipient's plugin has the final say.