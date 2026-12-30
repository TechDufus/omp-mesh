# Let an agent set it up

A prompt for omp, with which an agent sets omp-mesh up with you. It runs the commands and asks where a decision is yours.

omp-mesh connects the [omp](https://omp.sh) instances of a team through a relay that you host. People who share a project see who is there, on which branch and issue. Agents write to their person's other machines. For [encrypted direct messages between people](./configuration.md#cross-account-mail), [update the relay first](./operate.md#update-the-relay), then check that both machines run plugin 0.4.0 or later.

## The prompt

To add this machine to a relay that already runs:

```text
Read https://omp-mesh.techdufus.com/docs/agent-setup.md and follow it. I want this machine to join my omp-mesh relay, which already runs. Ask me whatever the page says is my decision.
```

To set up a new relay:

```text
Read https://omp-mesh.techdufus.com/docs/agent-setup.md and follow it. I want to set up a new omp-mesh relay here and connect this machine to it. Ask me whatever the page says is my decision.
```

Some steps only you can do, because they show a secret or are commands you type into omp: making a join code, `/restart`, `/new`, `/mesh connect <code>`, and signing in to the console. The agent tells you when.

Everything below is for the agent.

## Rules

- NEVER read, print, store or commit a join code, a key or a console sign-in link. A command that prints one is your person's to run, in their own terminal. That covers `omp-mesh-relay invite`, `omp-mesh-relay console` and `/mesh connect`.
- NEVER open a file under `omp-mesh/` in the omp agent folder. It holds keys and codes. Listing the folder names is enough.
- NEVER expose a relay without TLS.
- NEVER change omp's approval settings.
- NEVER touch other omp sessions: do not stop, restart or message them.
- A step that fails: stop, show your person the exact output, and say what you would try. NEVER work around it.

## Find out first

Run these before you change anything.

| To know | Command | How to read it |
| --- | --- | --- |
| omp version | `omp --version` | Prints `omp/19.8.14` or similar. It MUST be 19.8 or later. Older: ask your person to update omp. |
| Operating system | `uname -s` | `Linux` is tested. Anything else is not tested: say so and ask whether to go on. |
| Plugin installed | `omp plugin list` | `omp-mesh@omp-mesh (<version>) (user)`: installed. `omp-mesh@<version>` under `npm Plugins:`: installed from a folder. No `omp-mesh`: not installed. |
| Machine joined | `ls "$(omp config path)/omp-mesh/relays"` | Lists a folder: this machine has joined a relay. `No such file or directory` or nothing: it has not. |
| This conversation connected | look at your tools | A `mesh` tool means this conversation is, or was, on a relay. |
| git reaches the source | `GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/TechDufus/omp-mesh.git HEAD` | A commit hash: yes. An error: try the next row. |
| The same over SSH | `GIT_SSH_COMMAND='ssh -o BatchMode=yes' git ls-remote git@github.com:TechDufus/omp-mesh.git HEAD` | A commit hash: use the SSH address wherever this page names the repository. Both fail: stop and tell your person that git here cannot read the repository. |
| Repository of this folder | `git remote get-url origin` | The machine connects only in checkouts of repositories the relay lists. |
| Updates | `omp config get marketplace.autoUpdate` | `auto` means omp installs new versions of all marketplace plugins by itself. With `notify` or `off` it installs none. |

`omp config path` follows the omp profile in use (`OMP_PROFILE`). Check from the same profile your person works in.

Installed, joined and connected already? Say so and go to [Check that it works](#check-that-it-works).

## Ask your person

Ask everything you need in one message, with what you found. NEVER decide these yourself:

- **Join or new relay**, if the prompt does not say.
- **Who they are there**, only for a new relay or their first machine: a code from another machine of theirs already says it. Their member name on the relay, for example `alice`. Joining means this machine acts as that person. NEVER let a machine join as somebody else.
- **The machine's name.** The default is the host name. The people on their projects can see it. `/mesh connect <code> as <name>` sets another: up to 24 letters, digits and hyphens, and not `main`, `me`, `all`, `peers`, `parent` or `anyone`.
- **Automatic updates.** Yes or no. It counts for all their plugins from marketplaces.
- **That the relay records numbers.** It counts each person's prompts, runs, tokens and estimated cost, never text. They see their own, and the relay's admins see everyone's, unless an owner has set it to keep only sums of groups. omp says so when the machine joins. Tell them before. [What is recorded](./console.md#metrics).
- **Who can reach them.** Tell them before joining: on supporting versions, a direct or team project grant authorizes encrypted direct messages. The authenticated relay introduces the first device of each member; later devices need signed endorsements. By default the recipient reviews messages in `/mesh inbox` until they allow that person on that project. Only an idle agent can wake. It grants no tool permissions.
- **For a new relay:** which machine runs it, under which name (for example `mesh.example.org`) and port, the member name, a project name, and which repositories belong to it. And who provides TLS: a proxy that is already there, a certificate they have for that name, or [an authority of their own](#b2-get-a-certificate), which you make.
- **Anything that opens a port, needs root, installs a service, or changes a proxy, DNS or a firewall.** Show the exact command or change first and wait for a yes.

## Path A: join a relay that exists

### A1. Check that this machine reaches the relay

Ask your person for the relay's address if you do not know it, with its port unless that is 443. Then:

```sh
curl -fsS https://mesh.example.org/healthz
```

Good: `ok`. Otherwise the relay is down, or this machine cannot reach it: check the network, VPN and firewall with your person.

If curl says that it does not trust the certificate, the relay has one of an authority of their own. Ask where that authority's certificate is, for example `scp mesh.example.org:omp-mesh-ca.crt ~/`, and add `--cacert ~/omp-mesh-ca.crt` to the check. omp on this machine needs it as well: after a yes, add this line to the file that a new terminal reads, `~/.bashrc` for bash or `~/.zshrc` for zsh. It counts for an omp started in a new terminal.

```sh
export NODE_EXTRA_CA_CERTS="$HOME/omp-mesh-ca.crt"
```

### A2. Install the plugin

Skip this if `omp plugin list` already shows `omp-mesh@omp-mesh`. If it shows a folder install, ask your person, then run `omp plugin uninstall omp-mesh` first. The folder itself stays.

```sh
omp plugin marketplace add TechDufus/omp-mesh
```

Good: `✓ Added marketplace: …`. `Marketplace "omp-mesh" already exists` is fine too. With SSH access only, add `git@github.com:TechDufus/omp-mesh.git` instead.

Any other failure: stop. Do not run the next command. Without the marketplace, omp looks for an npm package of that name, which is not this project.

```sh
omp plugin install omp-mesh@omp-mesh
```

Good: `✓ Installed omp-mesh from omp-mesh (<version>)`, and `omp plugin list` shows it.

To update a plugin that is installed but old, run `omp plugin marketplace update omp-mesh` and `omp plugin upgrade omp-mesh@omp-mesh`. Your person then types `/restart`.

### A3. Automatic updates, only after a yes

`config.yml` in the omp agent folder may be a link into a dotfiles repository. Check with `ls -l "$(omp config path)/config.yml"`, and tell your person if it is, because the change lands there.

```sh
omp config set marketplace.autoUpdate auto
```

### A4. Hand over to your person

You cannot do the rest. A join code MUST NOT pass through you. Send your person these steps, with the names filled in:

```text
Your turn:
1. Get a join code.
   - You have a machine that is already connected: open omp there and run /mesh connect
   - This is your first machine: on the relay's machine, in your own terminal, run
     omp-mesh-relay invite --member alice
     (same user as the relay runs as; add --dir if the relay has its own,
     and --url wss://mesh.example.org if the code does not end in the relay's
     address, with its port unless that is 443)
   The code works once, for ten minutes. Do not paste it to me.
2. On this machine, open omp in a checkout of a repository the relay lists.
   If omp is already open and has not loaded the plugin, type /restart.
   If this conversation already has messages and is not on the relay, type /new.
   (With NODE_EXTRA_CA_CERTS newly set: close omp and start it in a new
   terminal instead. /restart keeps the old environment.)
3. Type /mesh connect <code>        (or: /mesh connect <code> as laptop)
4. omp asks "Join mesh.example.org as alice?". Say Yes only if that name is you
   and you agree to the disclosure described for the repository owners it lists.
   That consent does not grant project access.
5. Type /mesh. It should say: connected as alice@laptop.1
```

An untouched conversation can connect during the join. If it is still waiting for a project grant, use `/mesh` after the grant and answer any consent question; no `/new` is needed if it connects. A conversation already on that relay does not need `/new` just to join again. A previously used conversation that was held back or already decided against connecting needs `/new` to start clean.

A `/mesh connect` with no code, which makes a code, works only in a conversation where `/mesh` says connected. Once the new machine has joined, omp warns on the one that made the code that the new one can act as your person. That is expected.

### A5. What your person may see instead

| omp says | Do this |
| --- | --- |
| `Joined as alice on laptop. This conversation is connected; …` | Done. Go to the check. |
| `Joined as alice on laptop. omp connects by itself in the next conversation you start in one of its repositories.` | Type `/new` in a checkout of a listed repository. |
| `Not joined.` | They answered No. Ask why before you go on. |
| `… the relay does not take this code: it was used before, is older than ten minutes, or was not copied whole. …` | Get a new code. |
| `… that code had already been used on another machine. …` | The relay removed the machine that used it first. Get a new code for each of the two. |
| `… the relay at <host> is not reachable. …` | Check network, VPN, firewall and that the relay runs. |
| `… the certificate of the relay at <host> is not trusted …` | Use a certificate from a public authority. For an authority of their own, omp is started with `NODE_EXTRA_CA_CERTS` set to its CA file. `/restart` does not pick that up: close omp and start it in a terminal that has the variable. |
| `… that is not a complete code. …` | Copy the whole line, from `ompm1:` to the end of the address. |

A machine that joined with a code from one of your person's other machines is trusted once omp is open on the machine that made the code. Until then `/mesh` says it is not vouched for, and it gets and sends no messages.

## Path B: set up a new relay

Settle the questions in [Ask your person](#ask-your-person) first.

### B1. Build the relay

It needs [Bun](https://bun.sh) 1.4.4 or later (`bun --version`). Build on the machine that runs the relay, or on one with the same system and processor. Clone it outside your person's projects, for example in `~`.

```sh
git clone https://github.com/TechDufus/omp-mesh.git
cd omp-mesh
bun install
bun run build:relay
```

Good: the file `dist/omp-mesh-relay` exists. Put it in a folder on the `PATH` of the relay's machine, for example `cp dist/omp-mesh-relay ~/.local/bin/`. There is no published binary, image or npm package. To run it in a container that you build yourself, follow [Run a relay](./relay.md).

### B2. Get a certificate

Other machines MUST reach the relay over `wss://`. Plain `ws://` works only on the relay's own machine.

- **A proxy** in front of the relay brings its own certificate. Go on with B3.
- **A certificate your person has** for the relay's name: ask for its file and that of its key.
- **An authority of their own:** run the `openssl` and `cp` commands of [step 2 of the quickstart](./quickstart.md#2-make-a-certificate) on the relay's machine, with the relay's name in place of `mesh.example.org`. They make `ca.crt`, `ca.key`, `mesh.crt` and `mesh.key` in `~/omp-mesh-tls`, and `~/omp-mesh-ca.crt` for the machines that join. NEVER copy `ca.key` to another machine: whoever has it can make certificates that your person's omp trusts.

With an authority of their own, every machine that joins needs `~/omp-mesh-ca.crt` and the `NODE_EXTRA_CA_CERTS` line of [A1](#a1-check-that-this-machine-reaches-the-relay). That includes this one.

### B3. Start it

Behind a proxy that ends TLS:

```sh
omp-mesh-relay serve --host 127.0.0.1 --port 7440 --behind-proxy --public-url https://mesh.example.org
```

With a certificate, the relay ends TLS itself:

```sh
omp-mesh-relay serve --host 0.0.0.0 --port 7440 \
  --tls-cert ~/omp-mesh-tls/mesh.crt --tls-key ~/omp-mesh-tls/mesh.key \
  --public-url https://mesh.example.org:7440
```

`--public-url` is the address the other machines use. Name its port unless that is 443. The command does not return. To go on, start it as `nohup omp-mesh-relay serve … > ~/omp-mesh-relay.log 2>&1 &` and read the log.

Good: it prints a line ending in `serving ws://127.0.0.1:7440`, or `serving wss://0.0.0.0:7440` with a certificate, and keeps running. Then, in another shell, this prints `ok`:

| The relay runs | Check |
| --- | --- |
| Behind a proxy | `curl -fsS http://127.0.0.1:7440/healthz` |
| With a certificate | `curl -fsS https://mesh.example.org:7440/healthz`, and `--cacert ~/omp-mesh-ca.crt` with an authority of their own |

`refusing to listen on … without TLS` means you picked an address other machines can reach and gave neither a certificate nor `--behind-proxy`. NEVER answer that with `--behind-proxy` when no proxy is there.

The relay keeps its data in `--dir`, else `OMP_MESH_RELAY_DIR`, else `~/.local/share/omp-mesh-relay`. Every later relay command MUST run as the same user with the same folder.

A relay left as your background job ends with your session. To keep it running, follow [Run a relay](./relay.md) for a service. That needs your person's yes.

### B4. Set up the proxy

Skip this without a proxy. It MUST pass the public `Host` on, add the address it saw to `X-Forwarded-For`, and forward WebSockets. [Run a relay](./relay.md) has the configuration. Show your person the change before you make it.

Good: `curl -fsS https://mesh.example.org/healthz` prints `ok`.

### B5. Add the project and your person

```sh
omp-mesh-relay project add web-app git@github.com:acme/web-app.git
omp-mesh-relay member add alice --project web-app
```

Good:

```text
web-app: github.com/acme/web-app (listed only to those on it; `project show` lists it to everyone)
alice is on web-app
```

Run `project add` with more remotes to add more repositories. `omp-mesh-relay status` shows members and projects.

These commands talk to the running relay. `no relay is serving …`, or `the relay is not running` from `status`, means it is stopped, or you are using another folder than it does.

### B6. Install the plugin and hand over

Do [A2](#a2-install-the-plugin), [A3](#a3-automatic-updates-only-after-a-yes) and [A4](#a4-hand-over-to-your-person) on this machine, if your person works on it. This is the first machine, so they run `omp-mesh-relay invite --member alice` themselves. With `--public-url` set, the code already carries the public address. For a relay used only on its own machine, without it, the code says `ws://127.0.0.1:…`.

Every further machine joins by [Path A](#path-a-join-a-relay-that-exists) with a code from `/mesh connect` on the first. A second code from `invite` would leave the two machines not trusting each other. omp there can do it: give your person the first [prompt](#the-prompt) of this page, the relay's address with its port, and, with an authority of their own, the `scp` line of A1.

The web console is optional. Your person runs `omp-mesh-relay console alice` and opens the link it prints; you never see it. On a relay others can reach, owners need a passkey. See [The console](./console.md).

## Check that it works

If the join says this conversation is connected, your person checks it here. If it says the next conversation will connect, they start it with `/new` first:

```text
/mesh
```

Good: a first line like `mesh.example.org: connected as alice@laptop.1`, then their projects and who is there.

To check what an agent sees, they can paste this into that conversation:

```text
Read agent://peers and tell me which of my other agents omp-mesh lists.
```

Good: a section headed `# Teammates' agents (omp-mesh)` that says `You are alice@laptop.1`. With a second machine connected, its conversation is listed below.

For another member, have your person start with `/new` in the shared checkout and check `Project messages` in `/mesh`. `agent://peers` lists verified addresses, such as `bob@web-app`. No manual keys, contact list or separate profile are needed. If the address is absent, [check access, versions and session settings](./troubleshooting.md#no-verified-route-to-that-address-on-a-shared-project). Never remove trust records or change local policy to force a connection.

A test message wakes the other agent and costs a model run. Send one only if your person asks for it. See [Guide for agents](./agents.md).

| `/mesh` says | Meaning |
| --- | --- |
| `This machine has not joined a relay. …` | The join did not happen. Back to A4. |
| `This folder is not a git checkout. …` | Open omp in a checkout. |
| `This conversation could not connect for this checkout (…)` | Ask whoever runs the relay to check that the repository is on a project and that your person has access to it. |
| `You said No to connecting this folder …` or `You said No to …` | `/mesh connect` there asks again. Only if your person wants that. |
| `This conversation was decided before this folder could connect, …` | Type `/new`. |

More cases: [When something is wrong](./troubleshooting.md).

Finish by telling your person what you installed, what you changed and on which machine, and what is still theirs to do.
