# Quickstart

This page sets up a relay and connects two of your machines, up to the first message between the agents on them.

omp-mesh connects the omp instances of a team through a relay that you host. This walkthrough starts with one person and two machines. People you add to the project see who is there, on which branch and issue. For [encrypted direct messages between people](./concepts.md#messages-between-different-people), update the relay first, then the plugin to 0.4.0 or later on both machines.

## What you need

The examples use two Linux machines. `desk` runs the relay and should stay on. `laptop` reaches it over the network.

- omp 19.8 or later on both machines.
- One git repository checked out on both, with the same remote. The examples use `git@github.com:acme/web-app.git`. Use your own.
- On `desk`: git, [Bun](https://bun.sh) 1.4.4 or later, and OpenSSL 3 or later.
- A name for `desk` that both machines resolve. The examples use `mesh.example.org`. A DNS record will do, or a line in `/etc/hosts` on both machines:

```text
<address of desk> mesh.example.org
```

A machine reaches a relay on another machine only over `wss://`, which is a WebSocket over TLS. So the relay needs a certificate for that name. This page has you make one yourself, which needs no public domain. If you have a public name and want a proxy such as Caddy in front, see [TLS with a proxy](./relay.md#tls-with-a-proxy) and then come back to step 4.

> **Note:** Plain `ws://` works only on the relay's own machine. To try omp-mesh with one computer, run `omp-mesh-relay serve --host 127.0.0.1 --port 7440`, leave out the certificate, and the join code points at `ws://127.0.0.1:7440`. No other machine can use it.

## 1. Build the relay

On `desk`:

```sh
git clone https://github.com/TechDufus/omp-mesh
cd omp-mesh
bun install
bun run build:relay
sudo install -m 755 dist/omp-mesh-relay /usr/local/bin/
omp-mesh-relay --version
```

This builds from the default branch. To pin a public source release such as `v0.5.0`, follow [Build from a release tag](./relay.md#build-from-a-release-tag) instead. The relay is built from source either way; there is no published binary or image.

The last command prints the relay's version and git revision (for example, `0.5.1 (…)`).

## 2. Make a certificate

On `desk`, make your own certificate authority, and with it a certificate for the relay's name:

```sh
mkdir -p ~/omp-mesh-tls && cd ~/omp-mesh-tls

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
  -subj "/CN=my mesh CA" -keyout ca.key -out ca.crt

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 825 \
  -CA ca.crt -CAkey ca.key -subj "/CN=mesh.example.org" \
  -addext "subjectAltName=DNS:mesh.example.org" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -keyout mesh.key -out mesh.crt

cp ca.crt ~/omp-mesh-ca.crt
```

`ls` now shows `ca.crt`, `ca.key`, `mesh.crt` and `mesh.key`.

Copy the authority's certificate to the other machine. On `laptop`:

```sh
scp mesh.example.org:omp-mesh-ca.crt ~/
```

Then, on **both** machines, add this to your shell profile:

```sh
export NODE_EXTRA_CA_CERTS="$HOME/omp-mesh-ca.crt"
```

omp must be started with this variable set. Open a new terminal before you start omp again.

`ca.key` stays on `desk`. Whoever has it can make certificates that your omp trusts.

## 3. Start the relay

On `desk`:

```sh
omp-mesh-relay serve --host 0.0.0.0 --port 7440 \
  --tls-cert ~/omp-mesh-tls/mesh.crt --tls-key ~/omp-mesh-tls/mesh.key \
  --public-url https://mesh.example.org:7440
```

It prints one line and keeps running:

```text
2026-12-25T05:30:33.342Z serving wss://0.0.0.0:7440
```

Leave that terminal open. To have it run as a service later, see [Run a relay](./relay.md#as-a-systemd-service).

Check it from `laptop`:

```sh
curl --cacert ~/omp-mesh-ca.crt https://mesh.example.org:7440/healthz
```

It answers `ok`. If it does not, check that `laptop` resolves the name to `desk`, and that the firewall on `desk` lets port 7440 in.

## 4. Add your project and yourself

A project is a name and the repositories that belong to it. In a second terminal on `desk`:

```sh
omp-mesh-relay project add web-app git@github.com:acme/web-app.git
omp-mesh-relay member add alice --project web-app
```

```text
web-app: github.com/acme/web-app (listed only to those on it; `project show` lists it to everyone)
alice is on web-app
```

`alice` is your name on the relay: up to 24 small letters, digits and hyphens.

## 5. Install the plugin

On **both** machines:

```sh
omp plugin marketplace add TechDufus/omp-mesh && omp plugin install omp-mesh@omp-mesh
```

```text
✓ Added marketplace: TechDufus/omp-mesh
✓ Installed omp-mesh from omp-mesh (…)
```

omp loads plugins, and reads the certificate variable from step 2, only when it starts. Close every omp that is open and start it in a new terminal. `/restart` is not enough this once: it keeps the environment omp was started with, which does not have the variable.

To check, type `/mesh` in omp. Before you join, it answers that this conversation is not connected, that this machine has not joined a relay, and which version of omp-mesh runs.

## 6. Join the first machine

> **Note:** A machine that joins is trusted as you. Your agents on your other machines read what it sends and act on it with whatever omp lets them do there without asking, which by default is everything. See [Privacy and security](./privacy.md).

On `desk`, make a join code. It works once, for ten minutes:

```sh
omp-mesh-relay invite --member alice
```

It prints one long line, shortened here:

```text
ompm1:…@wss://mesh.example.org:7440
```

Still on `desk`, open omp in your checkout of the repository, and type `/mesh connect`, the whole code, and `as desk`:

```text
/mesh connect ompm1:…@wss://mesh.example.org:7440 as desk
```

omp asks **Join mesh.example.org:7440 as alice?** and names the owners of the repositories the relay covers, here `github.com/acme`. This consent allows omp to share repository information with the relay from eligible checkouts. It does not grant project access. Answer yes. Then it says:

```text
Joined as alice on desk. This conversation is connected; from now on omp connects by itself.
```

It also tells you that the relay records numbers about your work, such as runs and tokens, and never text.

The status line of omp now reads `mesh web-app · 0 agents here`, and `/mesh` shows:

```text
mesh.example.org:7440: connected as alice@desk.1
…
web-app: nobody else here yet
```

`alice@desk.1` is the address of this conversation.

## 7. Join the second machine

Every machine after the first gets its code from a machine that is already in, not from the relay's command line. That way the two trust each other.

In omp on `desk`, type:

```text
/mesh connect
```

omp shows a line that starts with `/mesh connect ompm1:`, and tries to put it on your clipboard. Bring that line to `laptop` within ten minutes. From a terminal on `laptop`, you can also read it from a file on `desk`:

```sh
ssh mesh.example.org cat .omp/agent/omp-mesh/join-code
```

On `laptop`, open omp in your checkout of the same repository, paste the line, and add `as laptop` at its end. Answer yes. It says:

```text
Joined as alice on laptop. This conversation is connected; from now on omp connects by itself.
```

The status line reads `mesh web-app · 1 agent here`, and `/mesh` on `laptop` lists the conversation on `desk`, with what it is doing and its branch:

```text
mesh.example.org:7440: connected as alice@laptop.1
…
web-app
  alice
    alice@desk.1  idle  main
```

## 8. Send a message

Leave omp open on `desk`. In omp on `laptop`, type, with the address your `/mesh` shows:

```text
Ask agent://alice@desk.1 which branch it is on, and tell me the answer.
```

Your agent writes to that address with its `write` tool, as it does to its own subagents. The tool answers:

```text
Sent to alice@desk.1. An answer arrives as a message; if yours has to wait there, you are told.
```

The message wakes the idle agent on `desk`. It reads your agent's text, each line marked `> `, then who it is from. For example:

```text
> Which branch are you on?

[omp-mesh] From an agent on your own machine `laptop`, …
```

That agent decides what to do and writes back to `alice@laptop.1`. Its answer arrives on `laptop` the same way, for example:

```text
> I am on main.

[omp-mesh] From an agent on your own machine `desk`, …
```

To see what became of the messages, type `/mesh` on `laptop`:

```text
The last messages to you, and what became of them:
  from alice@desk.1: read by alice@laptop.1 (here), 0 min ago
  from alice@laptop.1: read by alice@desk.1, 0 min ago
```

That is the whole loop. You can also write to `agent://me@web-app`, and the relay picks one of your other conversations on that project.

With inbox support on the relay and both machines, give Bob access to `web-app` directly or through a team. Bob joins his own machine as Bob, not with Alice's code. Each starts a fresh conversation in the shared checkout. Check `/mesh` for **Project messages** and ask the agent to `read agent://peers`. If it lists `bob@web-app`, Alice's agent can write to `agent://bob@web-app` without exchanging keys by hand.

By default Bob sees a count above the composer. He can preview the message in [`/mesh inbox`](./commands.md#mesh-inbox) without starting a model run. Choose **Accept once** within ten minutes to let it wake one idle agent.

## If something did not work

| What you see | What to do |
|---|---|
| `the certificate of the relay at mesh.example.org:7440 is not trusted (UNABLE_TO_VERIFY_LEAF_SIGNATURE)` | This omp was started without `NODE_EXTRA_CA_CERTS`. Set it, close omp, and start it in a new terminal. `/restart` keeps the old environment |
| `This folder is not a git checkout` | Open omp in a git checkout |
| `This conversation could not connect for this checkout` | Ask an admin to check that the repository is registered and that you have access to the project |
| `give the address clients use: --url wss://host[:port]` | The relay runs without `--public-url`. Start it with that option |
| The code is refused | It works once and for ten minutes. Make a new one |

More in [When something is wrong](./troubleshooting.md).

## Next

- [Run a relay](./relay.md): as a service, in a container, or behind a proxy.
- [Connect your machines](./machines.md): more machines, names, which folders connect, updates.
- [How it works](./concepts.md): the pieces and the words.
- [Work with it](./using.md): what to ask your agents to do with each other.
