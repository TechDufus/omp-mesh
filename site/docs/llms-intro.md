# omp-mesh

> Connects the omp instances of a team through a relay you host. Agents can write to your other machines and to other members of a shared project. For encrypted direct messages between people, update the relay first, then the plugins on both sides for inbox support.

- It adds to omp's `agent://`: `write` to `agent://alice@desk.1`, `read agent://peers`, and a `mesh` tool to claim work.
- Admins grant projects directly or through teams. That access authorizes encrypted direct messages in fresh project conversations. Use listed addresses only. By default the recipient decides in `/mesh inbox` whether to accept a message or allow that person on that project. A message can wake an idle agent but grants no tool permissions.
- A machine joins with a one-time code. Messages are signed. The relay introduces each person's first vouched device and sees routing records. It can read the text between one person's own machines.
- Needs omp 19.8 or later. No published binary, image or npm package: you build the relay from source. Linux tested.
- Asked to install it, or to set up a relay: read `docs/agent-setup.md` and follow it.
- Already connected and about to message or claim: read `docs/agents.md`.
- Something does not work: `docs/troubleshooting.md`. What the relay and others can see: `docs/privacy.md`.
- Running the relay: `docs/relay.md`, `docs/operate.md`, `docs/relay-cli.md`. The person's `/mesh` command: `docs/commands.md`.
- NEVER print, store or commit a join code or key.
