# Dogfooding between two machines

> 2026-12-22, two rounds. Evidence, not the design: [phase 1](../phase-1.md) and [decisions](../decisions.md) win where they differ.

Three testers worked alone, as outsiders, with a clone, the README and two real Linux machines: one used omp in Tern with a real model on both ends, one set up and ran the relay, one wrote a client from the documents and attacked. Then everything was fixed and they tried again.

## Found and fixed

| What went wrong | Found by | Now |
|---|---|---|
| omp in Tern crashed as soon as a teammate appeared: its tray subscribes to every agent | first live run | Teammates have omp's whole session interface and no card in the tray. A test runs omp in a headless Tern |
| Many subagents at once: those on worker threads crashed at their start | Tern, round two | Teammates cross threads. A test starts twelve |
| A message answered by a side turn never reached the agent at work; two agents built to different contracts | Tern and operator | D44 |
| A message of legal size, but larger as JSON, was reported sent, lost, and took the connection down for a minute or two | attacker | Measured before it leaves |
| "Sent" without the relay's word; held messages looked sent; `wait` hung or gave false reasons | all three | Said only when accepted; the sender hears why something is held |
| A backup lacked the relay's key and the removed machines | operator | One file has all of it; `restore` checks it |
| A machine that joined before a project existed never connected | operator | The list is fetched again when a repository is unknown |
| A git `include`, which `ovnfs` leaves behind, made a checkout unjudgeable | operator | Includes, rewrites, global configuration and borrowed objects are read |
| `git diff` and searches in a public clone showed unpublished work without a hold | while fixing | They hold |
| A queued message started a run with tools after an abort | while fixing | The run is ended before its first model call |

About fifty smaller ones: error texts, the join code, `/mesh`, relay commands, logs, the protocol page.

## Numbers

| | Round one | Round two |
|---|---|---|
| Messages lost in outages of 30 seconds to 11 minutes | 0 | 0 |
| Messages handled twice | 5 | 0 |
| Prompts a person typed to get both halves of an app built | 7 | 1, and 3 dialogs |
| Delivery there and back, median and 99th percentile | 14.5 and 54.9 ms | 11.7 and 32.4 ms |

Relay memory stayed near 60 MiB, and near 90 MiB with 200 connections or 10,000 stored messages.

## Left as it is

- The limits of D19 stop two agents after about three exchanges in ten minutes, since questions and answers both count.
- A stolen key can steer an agent at work until it is removed (D44), and taking someone's messages shows only in `/mesh`.
- The push gate recognises text; encodings and scripts get past it. (Removed since: D52.)
- A machine is named after its host unless told otherwise.

## Since messages wake an agent (D53)

2026-12-23, two real Linux computers, a real model on both ends, the two agents building omp-mesh itself. An observation of one evening, not a measurement.

- **Held:** idle agents carried out what the other one asked, with tools, nobody typing or approving there: checking an installed build, auditing phase 1, tracing two bugs to their causes. The answers came back by themselves.
- **Did not hold:** over a limit of D19 a message waited until somebody typed, also long after the limit was over, and one that was read late made the next one wait too (#40).
- **A computer out of memory** dropped off the relay again and again while omp stalled, up to 27 seconds at a time. No message was seen to be lost.

## Not tested

macOS, a lid closed for hours, clocks that are off on a real machine, two relays at once between two machines, frames that trickle in.
