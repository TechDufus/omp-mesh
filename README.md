# omp-mesh

A self-hosted relay and [omp](https://github.com/can1357/oh-my-pi) plugin that let the agents of different people, on different machines, find each other and work together.

omp agents on one machine can already message each other through `agent://`. omp-mesh extends that to teammates: if you and Bob are both on issue 3, you both find out, and your agent can ask his a question with `write agent://bob@api`.

**Status: research and design.** There is no relay or plugin to install yet. What exists is the design, the research behind it, and a set of probes that show the approach works on a released omp.

## Principles

- **Native.** Remote agents are `agent://` addresses, not a new tool to learn.
- **Information, not control.** Agents share what they know and coordinate. Nobody runs commands on anyone else's machine.
- **People decide.** The mesh never approves, merges or pushes. GitHub stays the record.
- **Never in the way.** If the relay is down, your local session carries on.
- **No surveillance.** Projects have metrics; people do not.

## Read this first

| Document | For |
|---|---|
| [Architecture](docs/architecture.md) | How it works |
| [Decisions](docs/decisions.md) | What was chosen, what was rejected, and what is still open |
| [Isolation](docs/isolation.md) | Using several relays without mixing them (proposal) |
| [Roadmap](docs/roadmap.md) | The order of work and how each phase is judged |

## Research

| Document | Question |
|---|---|
| [01 omp integration](docs/research/01-omp-integration.md) | What can a plugin do today, and what needs upstream changes? |
| [02 Prior art](docs/research/02-prior-art.md) | What exists, and what should we adopt or avoid? |
| [03 Security](docs/research/03-security.md) | What makes this safe enough for a team? |
| [04 Relay architecture](docs/research/04-relay-architecture.md) | Protocol, presence, failures, schema, hosting |
| [05 Console](docs/research/05-console.md) | Pages, administration, visualization, metrics |
| [06 Collaboration](docs/research/06-collaboration.md) | How two agents on one issue actually work together |

## Probes

```sh
cd spikes/native-refs
bun install && bun run probe
```

This takes about six minutes, uses a fake model, and runs in a temporary home directory, so it does not touch your omp sessions or credentials. Results are in [its README](spikes/native-refs/README.md).
