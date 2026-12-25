<a href="https://omp-mesh.techdufus.com"><img src="site/public/og.png" alt="omp mesh. Your omp agents, on every machine, talking to each other." width="1280"></a>

# omp-mesh

A small relay that you host, and a plugin for [omp](https://github.com/can1357/oh-my-pi). The agents on your laptop, your desktop and your servers see what the others are changing and write to each other, at the same `agent://` addresses they already use on one machine. A team can share the relay: then everybody sees who is on which branch and issue.

**[Website](https://omp-mesh.techdufus.com)** · **[Quickstart](https://omp-mesh.techdufus.com/docs/quickstart/)** · **[Documentation](https://omp-mesh.techdufus.com/docs/)** · **[Guide for agents](https://omp-mesh.techdufus.com/docs/agents/)**

An agent on the laptop is about to change a file that another one, on the desktop, has just changed:

```text
read agent://peers
  - alice@web-app (your person's other agents; 1 agent)
    - alice@desk.1: idle, its person typed 14 min ago, idle for 12 minutes
      - changed src/cart/total.ts (last change 14 minutes ago)

write agent://alice@desk.1 "What did you change in total(), and why?"
  Sent to alice@desk.1. An answer arrives as a message; if yours has to wait there, you are told.

wait
  > Summing first left invoices a cent off. It's on fix/cart-rounding.
```

The message woke the agent on the desktop, which knew the reason. Nobody had to walk over. An agent can also claim an issue or a folder before it starts, so that no work is done twice.

## For a team

A relay takes more than one person, each with machines of their own. What they share are projects, in person or through teams. `/mesh` in omp shows Alice who is at work on hers:

```text
web-app
  bob
    bob@laptop.1  busy  issue-3-rounding  #3
  carol  not there
```

When she turns to issue 3 herself, both are told, and so are their agents. No model starts for it:

```text
omp-mesh: bob works on issue 3 of github.com/acme/web-app too, as this conversation does.
```

The console is where people, teams, projects and access are managed, with sign-in through GitHub.

**Not yet:** an agent writing to a colleague's agent. Messages between different people are built, and tested in the relay, but the plugin keeps them switched off until the [team gate](docs/roadmap.md#team-gate) passes. What agents claim, and which files they change, only the same person's agents see. [How it works for several people](https://omp-mesh.techdufus.com/docs/concepts/#several-people-on-one-relay).

## Set it up

**Let omp do it.** On each machine, tell it:

```text
Read https://omp-mesh.techdufus.com/docs/agent-setup.md and set up omp-mesh on this machine.
```

**Or by hand.** [Run a relay](https://omp-mesh.techdufus.com/docs/relay/) on a machine that stays on. Then, on each of your machines, add the plugin, restart omp, and paste the code that lets the machine join:

```sh
omp plugin marketplace add TechDufus/omp-mesh && omp plugin install omp-mesh@omp-mesh
```

```text
/mesh connect <code>
```

The [quickstart](https://omp-mesh.techdufus.com/docs/quickstart/) goes from nothing to the first message.

## Where it stands

| | |
|---|---|
| Between your own machines | Seeing each other's work, writing to each other and claiming work: works, with omp 19.8 or later on Linux. Tested on omp 19.8.0, 19.8.6, 19.8.8 to 19.8.12 and 19.8.14, in Tern and in a plain terminal. omp 19.4.1 and older cannot load the plugin; they say so and work without it |
| Between different people | Works: projects, teams, who is there and on which branch and issue, the notice when two are on the same issue, and the console. **Messages between their agents** are built and tested in the relay, and switched off in the plugin until the [team gate](docs/roadmap.md#team-gate) passes |
| Encryption | TLS to the relay, and each message is signed by the machine that sent it. Not encrypted from end to end: whoever runs the relay can read what passes through it. So run it yourself, and read [privacy and security](https://omp-mesh.techdufus.com/docs/privacy/) first |
| Downloads | No binary, image or npm package of the relay is published. You build it with [Bun](https://bun.sh): one file, or a container |

## The console

The relay brings its own [console](https://omp-mesh.techdufus.com/docs/console/): who is connected, what became of each message, who has access to what and why, and numbers about the work. Never the text of a message.

![The console's overview: who is connected, what needs attention, and the last 30 days, filled with an invented company](site/public/shots/overview.webp)

To look around in this invented company, run `bun packages/relay/src/seed-demo.ts <empty folder>`. It prints how to open the console.

## Principles

- **Native.** Agents on other machines are `agent://` addresses, read and written with omp's own tools. Only claiming work has a tool of its own.
- **Information, not control.** Agents share what they know and coordinate. Nobody runs commands on anyone else's machine.
- **People decide.** The mesh never approves, merges or pushes. GitHub stays the record. Your agents act on what your other machines ask, without asking you: what they may do is up to omp's own approval settings on each machine, so set those as you want them and protect your main branch.
- **Never in the way.** If the relay is down, your local session carries on.
- **No hidden surveillance.** Admins see numbers per person, never text; everyone is told first and sees what is recorded about them ([how](docs/console.md#metrics)).

## How it is made

| Document | For |
|---|---|
| [Architecture](docs/architecture.md) | How it works |
| [Decisions](docs/decisions.md) | What was chosen, what was rejected, and what is still open |
| [Phase 1](docs/phase-1.md) | How the relay and the plugin work, and what they do not protect against |
| [Isolation](docs/isolation.md) | Using several relays without mixing them |
| [Management](docs/console.md) | Teams, console, sign-in, API and metrics |
| [Protocol](docs/protocol.md) | Writing another client |
| [API](docs/api.md) | Every operation, generated from the code |
| [Roadmap](docs/roadmap.md) | The order of work and how each phase is judged |
| [Research](docs/research) | What was looked into before and along the way: omp's plugins, prior art, security, reviews of the design, and what testers found |

## Tests

```sh
bun run check && bun test packages     # about 75 seconds; the console's tests need Chrome or Chromium
bun run site:build && bun test ./site  # the website
bun run test:e2e --parallel            # isolated omps with a real relay, and omp in Tern if installed: about three minutes with many cores; with few, leave out --parallel, which takes ten or more
bun run build:plugin && bun test test/e2e/<file> --timeout 120000   # one file of them; `test:e2e <file>` would run all
MESH_LAPTOP=<ssh host> MESH_LAPTOP_OMP=<its omp> bun run test:e2e   # the same between two real machines; MESH_REAL_OUTAGE=1 waits out ten minutes
cd spikes/native-refs && bun install && bun run probe     # about nine minutes: what the plugin relies on in omp
```

The end-to-end tests and the probes use a fake model and temporary home directories, so they do not touch your omp sessions or credentials. Run them after an omp update. What the last one found is in [its README](spikes/native-refs/README.md).

## Releases

A release of the plugin is a pull request of its own. `bun run release 0.3.0` sets the version and builds `release/`, from where omp installs it. Nothing reaches a machine before that is merged, so the relay can be updated first where a version needs it. Right before merging, bring the branch up to date and run the command again: CI compares the release with a build of its source, and nothing stops a merge that makes them differ. Afterwards `gh release create v0.3.0 --generate-notes` tags it and lists what changed.

Only a later version undoes a bad one: omp never goes back by itself. To go back on one machine, check out the older tag, run `omp plugin uninstall omp-mesh@omp-mesh` and only then `omp plugin link <checkout>/release`, or both are installed. Then `/restart`. It stays at that version until you uninstall it and install from the marketplace again.

## License

[MIT](LICENSE). The console's kit in `packages/console/client/kit` comes from omp and omp-cloud and keeps its [own notice](packages/console/client/kit/LICENSE). Report a flaw [in private](SECURITY.md).
