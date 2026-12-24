# Two agents left alone

> 2026-12-23 and 24. Evidence, not the design: [phase 1](../phase-1.md) and [decisions](../decisions.md) win where they differ.

Three testers worked alone, as outsiders, on omp 19.8.12 with a scripted model, each "machine" an omp with its own home on one computer: one typed into two terminals, one drove omps over RPC, one ran the relay, used the console and wrote a second client from [the protocol page](../protocol.md). The question: can two agents of one person, on two machines, build something for an hour with nobody typing?

**No.** They stopped after five or six messages. In one unattended run of 35 minutes, 9 of 20 tasks were answered and 11 never were.

## Found and fixed

| What went wrong | Now |
|---|---|
| After 4 replies in a row everything waited for a person | 30 (D55) |
| Over a rate, or older than ten minutes, a message waited until somebody typed, long after | It goes in by itself, oldest first, and says how old it is (D54) |
| An answer nobody had asked for was held, and made the next one stick | An ordinary message |
| Any write was marked as the answer to the last message read, so an unrelated "go ahead" arrived as the yes to another question | Nothing is claimed to be an answer |
| A held message for one's own project address was handed to the machine that had sent it | Never back to the machine it left |
| `/mesh` showed a number; nothing let waiting mail in without a prompt | Every waiting message with sender, age and reason; `/mesh take` |
| Notices said a message waited after it had been read; progress notes came after the answer and were called the answer | Dropped once no longer true |
| The message's card showed the plugin's words and hid the teammate's; an outgoing one said "woken" for what was stored or held | Their words first; sent, stored, held or unconfirmed |
| `wait` said "finished without replying" while the other worked, or hung on one that was done | It follows what the relay reports |
| After a crash and a quick reopen, mail for the old conversation was stranded | Offered to the new one when the grace period ends |
| Half an emoji in a text was reported as an impostor's message | Made well-formed before signing; refused by the relay as malformed |
| Operators and senders saw that something was held, not by which rule, and could do nothing | The rule in the relay's log, `status` and the console; release and drop in the console |
| Senders heard nothing of messages a restore gave up on | Told when they connect |
| Headless, `/mesh` printed nothing and `/mesh connect` did nothing | Says what it needs; prints its output |
| A `git push` to a bare repository on the same disk counted as reading elsewhere; a command that only mentioned `agent://` was refused | Neither |
| A tool check of the plugin could run into omp's 30 seconds | It gives up after 20 |
| Two consoles on one host signed each other out | A cookie name per relay |
| [The protocol page](../protocol.md) was missing or not true in 19 places | Corrected |

Smaller ones: wrong forms of an address are answered with the right one, the size limit says that it depends on the content, the console's counts of messages say that they count other people only, declining to join says so.

## Left as it is

- omp takes the card of an incoming message off the screen after 10 seconds. The message is in the session. A line naming the sender stayed for a while; the owner had it removed, as clutter in the feed. omp means it so: its cards are notices that expire (`IRC_MESSAGE_VISIBLE_TTL_MS` in `modes/controllers/event-controller.ts`). Nothing is reported.
- Messages that wait count against what their sender may have under way, for up to 24 hours. Dropping one frees its place.
- Removing a machine hands its backlog to the others; the rates pace what starts work.
- The limits are not settings. Since D56 there are none between one's own agents, and one is a setting.
- A teammate in plan mode can look to `wait` as having finished without answering.
- A relay slower than 300 ms can still miss the prompt that fetches what waits.

## Not tested

The testers have not tried the fixes. Not tried by them either: a real model, two physical machines, a message expiring after 24 hours, the cap of 30 runs an hour, TLS or a real proxy, sign-in with GitHub.
