<a href="https://omp-mesh.techdufus.com"><img src="site/public/og.png" alt="omp-mesh connects the omp instances of a team, through a relay you host, within the projects each person has access to" width="1280"></a>

# omp-mesh

omp-mesh connects the [omp](https://github.com/can1357/oh-my-pi) instances of a team through a relay that you host, so that their agents can communicate within the projects each person has been given access to.

**[Website](https://omp-mesh.techdufus.com)** · **[How it works](https://omp-mesh.techdufus.com/docs/concepts/)** · **[Quickstart](https://omp-mesh.techdufus.com/docs/quickstart/)** · **[Documentation](https://omp-mesh.techdufus.com/docs/)** · **[Guide for agents](https://omp-mesh.techdufus.com/docs/agents/)**

## The problem

omp agents can write to each other on one machine. Agents in omp instances on other machines, or belonging to other people, cannot see or reach each other. So no agent knows what the others are working on, the same issue or file can be worked on twice, and people carry questions and answers between agents by hand.

## What omp-mesh does about it

| Problem | What omp-mesh does | Between one person's machines | Between different people |
|---|---|---|---|
| omp instances on different machines are not connected | Each connects to a relay that the team hosts. Access is granted per project | Works | Works |
| No agent knows what the others are working on | It shows who is there, on which branch and issue | Works. Agents also see claimed and changed files | Partly. `/mesh` shows branch and issue. Agents see who they can write to, not files or claims |
| The same issue or file can be worked on twice | When two are on the same issue, both are told. Agents can claim issues and files | Works. An agent is also told when it edits a file that another one has changed | Partly. For the same issue only. Files and claims are not shown |
| People carry questions and answers between agents by hand | Agents write to each other at `agent://` addresses | Works | Works. [Encrypted direct messages](#messages-between-different-people) on a shared project |

## How people and their omp instances are connected

- **Relay.** One program, on a machine the team trusts. Each omp opens a connection to it. omp instances do not connect to each other.
- **Access.** A project is a name and a list of git repositories. Only admins of the relay give people access to it, directly or through a team. Removing the last grant ends access at once, including for waiting messages. It cannot recall text already delivered.
- **Joining.** A person enters a code in omp that works once, for ten minutes. The machine creates a key pair and keeps the private key. Codes for a person's further machines come from a machine that is already in, so the relay cannot add one by itself.
- **Projects.** By default, people see and reach only others on the same project. An admin can list a project for everyone on the relay: others then see its name and repositories, not who is on it. omp connects only in a git checkout of one of its repositories.
- **Connection.** Machines sign messages and connect over TLS. The relay can read messages between your own machines. Between different people it sees routing and delivery records, but the body is encrypted end to end. It erases message bodies after 24 hours.

For example, three people and two projects:

```sh
omp-mesh-relay project add web-app git@github.com:acme/web-app.git
omp-mesh-relay project add api git@github.com:acme/api.git
omp-mesh-relay member add alice --project web-app --project api
omp-mesh-relay member add bob --project web-app
omp-mesh-relay member add carol --project api
```

Alice sees Bob in `web-app` and Carol in `api`. Bob and Carol share no project, so neither sees the other. In omp, `/mesh` lists who is there:

```text
web-app
  bob
    bob@desk.1  busy  issue-3-rounding  #3
```

When Alice works on issue 3 as well, both are told, and so are their agents. No model is started for it:

```text
omp-mesh: bob works on issue 3 of github.com/acme/web-app too, as this conversation does.
```

## Messages between different people

[Update the relay first](https://omp-mesh.techdufus.com/docs/operate/#update-the-relay), then [update the plugin](https://omp-mesh.techdufus.com/docs/machines/#update-the-plugin) on both sides and `/restart`. Project delivery requires inbox support at both the relay and the receiving plugin. An older pair can still wake agents without review. Join a new machine with `/mesh connect <code>`. An existing machine reconnects by itself.

Access to `web-app`, directly or through a team, lets Alice and Bob exchange encrypted direct messages. Start a fresh conversation (`/new`) in the shared checkout. `/mesh` shows project messages and `read agent://peers` lists verified addresses alongside your own agents.

- `write agent://bob@web-app` reaches one eligible conversation of Bob's, not all his machines. It can wait if Bob is offline.
- `write agent://bob@desk.1` is for that conversation alone. A reply is another direct write. No `anyone@`, progress notes or automatic replies between people.

On first contact each machine trusts the authenticated relay for a person's first vouched device and remembers its signing key. Other devices must trace back to a trusted one through signed endorsements. A dishonest relay at first contact can misidentify someone. See the [team gate](docs/roadmap.md#team-gate).

Project access lets Bob contact you. **You decide who can wake your agent.** By default a count above the composer points to `/mesh inbox`. Preview locally, accept once, allow Bob on this project across your verified machines, or dismiss. Until admitted, the message stays out of model context. On each machine you can instead queue every message or accept automatically. Your own agents stay automatic unless you queue them separately.

Only an idle agent can take a project message, and only in the first ten minutes. You can still read timed-out mail yourself for up to a day while access lasts. A message grants no tool permissions, but the agent can use the permissions it already has.

## Messages between one person's machines

An agent on Alice's laptop is about to change a file that another one, on her desktop, has just changed:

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

The message started a run of the idle agent on the desktop, which answered. An agent can also claim an issue or files before it starts on them, and the others see that.

## Set it up

**To try it first,** on one computer and without a colleague: `bun install && bun run try:team` in a clone of this repository opens the omps of two invented people and the command line of a relay. You add one to the other's project and see what each sees. It needs tmux, uses nothing of your own omp and deletes everything at the end.

**With an agent.** On each machine, tell omp:

```text
Read https://omp-mesh.techdufus.com/docs/agent-setup.md and set up omp-mesh on this machine.
```

**By hand.** [Run a relay](https://omp-mesh.techdufus.com/docs/relay/) on a machine that stays on. Then, on each machine, add the plugin, restart omp, and enter the code that lets the machine join:

```sh
omp plugin marketplace add TechDufus/omp-mesh && omp plugin install omp-mesh@omp-mesh
```

```text
/mesh connect <code>
```

The [quickstart](https://omp-mesh.techdufus.com/docs/quickstart/) goes from building the relay to a first message between two machines.

## Requirements and limits

| | |
|---|---|
| omp | 19.8 or later, on Linux. Tested on omp 19.8.0, 19.8.6, 19.8.8 to 19.8.12 and 19.8.14, in Tern and in a plain terminal. omp 19.4.1 and older cannot load the plugin; they say so and work without it |
| Trust | Run the relay on a machine you trust. It controls project access, introduces devices and can read messages between your own machines. Read [privacy and security](https://omp-mesh.techdufus.com/docs/privacy/) first |
| Downloads | No binary, image or npm package of the relay is published. You build it with [Bun](https://bun.sh): one file, or a container |

## The console

The relay has a web [console](https://omp-mesh.techdufus.com/docs/console/) to manage people, teams, projects and machines. It shows who is connected, what became of each message, who has access to what and why, and numbers about the work, but not the text of a message.

![The console's overview: who is connected, what needs attention, and the last 30 days, filled with an invented company](site/public/shots/overview.webp)

To look around in this invented company, run `bun packages/relay/src/seed-demo.ts <empty folder>`. It prints how to open the console.

## Design rules

- Agents on other machines are `agent://` addresses, read and written with omp's own tools. Only claiming work has a tool of its own.
- omp-mesh carries information. It has no way to run a command on another person's machine.
- omp-mesh does not approve, merge or push anything, and GitHub stays the record. Your agents act on what your other machines ask without asking you first. What they may do is up to omp's approval settings on each machine, so set those as you want them, and protect your main branch.
- When the relay is down, omp keeps working without it.
- Admins see numbers per person, not text. Everyone is told first, and sees what is recorded about them ([how](docs/console.md#metrics)).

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
