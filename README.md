# omp-mesh

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img src="docs/assets/banner-light.svg" alt="omp-mesh — agents of different people, on different machines, working together" width="1280">
</picture>

A self-hosted relay and [omp](https://github.com/can1357/oh-my-pi) plugin that let the agents of different people, on different machines, find each other and work together.

**[omp-mesh.techdufus.com](https://omp-mesh.techdufus.com)** shows it at work and has the documentation: a [quickstart](https://omp-mesh.techdufus.com/docs/quickstart/), and a page that lets [your agent set it up](https://omp-mesh.techdufus.com/docs/agent-setup/).

omp agents on one machine can already message each other through `agent://`. omp-mesh extends that to teammates: if you and Bob are both on issue 3, you both find out, and your agent can ask his a question with `write agent://bob@api`.

**Status: phase 1.** The relay and the plugin work between your own machines. Messages between different people are built and tested in the relay but switched off in the plugin until the [team gate](docs/roadmap.md) passes. Tested on omp 19.8.0, 19.8.6, 19.8.8 to 19.8.12 and 19.8.14, on Linux, in Tern and in a plain terminal. omp 19.4.1 and older cannot load the plugin; they say so and work without it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <img src="docs/assets/architecture-light.svg" alt="How omp-mesh fits together: Alice's and Bob's machines connect outbound over wss:// to one self-hosted relay with a SQLite store and admin console; browsers reach the console over HTTPS" width="1200">
</picture>

## Set it up

The relay needs [Bun](https://bun.sh) 1.4.4 or later to build.

```sh
bun install
bun run build:relay     # dist/omp-mesh-relay, one file
```

On the machine that runs the relay, copy `dist/omp-mesh-relay` to a folder on your `PATH`, then:

```sh
omp-mesh-relay serve --host 127.0.0.1 --port 7440 --behind-proxy   # behind something that ends TLS
omp-mesh-relay project add web-app git@github.com:acme/web-app.git
omp-mesh-relay member add alice --project web-app
omp-mesh-relay invite --member alice --url wss://mesh.example.org
```

Start a relay behind a proxy with `--behind-proxy`: without it the relay takes what the proxy forwards to its loopback port for this machine's own, where it asks nobody for a passkey. A proxy in front must pass the public `Host` on, add the address it saw to `X-Forwarded-For`, and forward WebSockets. With `--behind-proxy` and an https `--public-url` the relay refuses anything else (only `/healthz` is exempt), says why in its log and under Health, and the console's link opens at the public address. Caddy does both headers by itself; nginx needs to be told:

```nginx
location / {
    proxy_pass http://127.0.0.1:7440;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 75s;
}
```

with `map $http_upgrade $connection_upgrade { default upgrade; '' close; }` beside the `server` block.

Machines reach it over `wss://`. `serve --tls-cert … --tls-key …` does that without a proxy; for a certificate of your own authority, set `NODE_EXTRA_CA_CERTS=<CA file>` on each machine before omp starts. Plain `ws://` works only on the relay's own machine.

On each of your machines:

1. Install the plugin. If it was installed from a folder before, run `omp plugin uninstall omp-mesh` first; the folder itself stays. Where git signs in to GitHub over ssh, write `git@github.com:TechDufus/omp-mesh.git` for `TechDufus/omp-mesh`.

   ```sh
   omp plugin marketplace add TechDufus/omp-mesh && omp plugin install omp-mesh@omp-mesh
   ```

   If omp says that the marketplace already exists, run only the second half. `omp plugin list` shows which version is installed. omp loads plugins only when it starts, so type `/restart` in every omp that is open: until then it goes on without the plugin, or with the copy it had, and does not say so.
2. If you like, let omp install new versions by itself. This is a setting of omp and counts for all your plugins from marketplaces. Where omp's `config.yml` is a link into a dotfiles repository, that is where the change lands: commit it there.

   ```sh
   omp config set marketplace.autoUpdate auto
   ```

   Without it nothing tells you of a new version: omp only writes it to its log.
3. Let the machine join, which it does once. Open omp in a project repository and paste `/mesh connect <code>`. It asks "Join as alice?"; say No to a code that is not your own. The first machine uses the code from `invite`. For every other one, run `/mesh connect` on a machine that is already in: only then do the two trust each other.

That is all. omp connects by itself in the repositories the relay lists. `/mesh` shows who is here, what waits for you and why, and why a folder is not connected; `/mesh take` lets in what waits without a prompt. The join line is three lines long, so `/mesh connect` also writes it to `omp-mesh/join-code` in the omp agent folder, readable by you alone, to fetch over SSH instead of selecting it.

**Updates.** With `auto`, omp looks for a new version when it starts, at most once a day. One that was installed while omp runs waits for a `/restart`, which goes on with the conversation; the status line says so until then. Without `auto`, or to have the newest at once, run `omp plugin marketplace update omp-mesh` and `omp plugin upgrade omp-mesh@omp-mesh`, then `/restart`. `/mesh` says which version runs. Updates come from this repository, never from the relay.

To go back to an older version, check out its tag, run `omp plugin uninstall omp-mesh@omp-mesh` and only then `omp plugin link <checkout>/release`, or both are installed. Then `/restart`. It stays at that one until you uninstall it and install from the marketplace again.

Your agents write to your other machines under your own name, which they may also spell `me`: `me@web-app` reaches whichever of your other conversations on that project the relay picks, `me@laptop.1` one conversation (`agent://peers` lists them). A message holds 32 KiB of text and at most 64 KiB once encoded for sending, where a newline or a quote takes two bytes and most other control characters six, so text full of them fits less.

A machine is called after its host name, and the people you work with see it. `/mesh connect <code> as <name>` gives it another.

## The console

```sh
omp-mesh-relay console alice     # prints a link that works once, within a minute; the first time it makes alice the owner
```

Open it on the relay's machine (behind a proxy it is the public address) and press "Sign in". It shows people, teams, projects and who has access to what and why, machines, deliveries without their text (why one waits, and your own to release or drop), audit log, service keys, health and settings, and [metrics](docs/console.md#metrics) per person, team and project: activity, runs, tokens, estimated cost, models, tools, and where something got stuck. Never text, only from conversations of the relay's projects, and everybody sees their own. `serve --time-zone Europe/Berlin` sets what a day is; one setting turns numbers per person off for good. Behind a proxy start the relay with `--public-url https://mesh.example.org`. Everything it does goes through the [API](docs/api.md).

Others sign in with GitHub, as members of your organization or as accounts you invite, once an owner has set it up under Settings in the console: see [signing in](docs/console.md#signing-in). `omp-mesh-relay invite --github <login>` invites from the command line.

**Owners and admins need a [passkey](docs/console.md#passkeys)** besides GitHub on every relay others can reach: register one in the console that `console <name>` opens, under My mesh; an owner makes a one-time code for each admin on the person's page. Start such a relay with `--public-url https://<name>` (a name, not an IP). Passkeys are bound to that name: if you change it, owners get in with `console` and register anew, admins with a new code.

To look around first: `bun packages/relay/src/seed-demo.ts <empty folder>` makes an invented company and prints how to open it.

## Run the relay

`omp-mesh-relay --help` lists every command, `status` who is online, `audit` what was done. The relay prints a line when a machine joins, connects, leaves or is refused, never the text of a message. It keeps everything in `--dir`, else `OMP_MESH_RELAY_DIR`, else `~/.local/share/omp-mesh-relay`.

Message text is erased 24 hours after sending. A new project is visible only to the people on it; `project add … --open` or the console shows it to everyone.

**Backup:** `omp-mesh-relay backup <file>` writes one file, without message text. It contains the relay's private key, so store it like one. After a restore, service keys and browser sessions are void. **Restore:** stop the relay, move `relay.db`, `relay.db-wal` and `relay.db-shm` away, leave `revoked.json`, run `omp-mesh-relay restore <file>`, start it again.

> A machine you removed after the backup was made stays removed only if `revoked.json` is still there. When you restore onto an empty disk, remove it again.

> Restoring loses the messages that were on their way: a backup has no text. Their senders are told when they connect, so that they can send again; the recipients hear nothing.

**As a service**, with its own user that owns the folder:

```ini
[Unit]
After=network-online.target
Wants=network-online.target

[Service]
User=omp-mesh
ExecStart=/usr/local/bin/omp-mesh-relay serve --host 127.0.0.1 --port 7440 --behind-proxy --public-url https://mesh.example.org --dir /var/lib/omp-mesh
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Run the other commands as that user with the same `--dir`. `GET /healthz` on the port says whether it is up. It reads TLS files only when it starts.

**In a container:** the `Dockerfile` builds an image that holds the relay and nothing else, not even a shell. It runs as user 65532, works with a read-only root filesystem, writes only to `/data`, and stops cleanly on SIGTERM.

```sh
docker build -t omp-mesh-relay .
docker run -d --name omp-mesh --restart unless-stopped \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -v omp-mesh-data:/data -p 127.0.0.1:7440:7440 omp-mesh-relay \
  serve --host 0.0.0.0 --port 7440 --behind-proxy --public-url https://mesh.example.org
docker exec omp-mesh omp-mesh-relay console alice
```

Inside the container the commands find the relay by themselves (`docker exec`, `kubectl exec`); it keeps its files in `/data/relay`. Leave that `--dir` alone when you mount a volume: the relay must own its directory, and the root of a volume often belongs to root. There is no health check in the image; have whatever runs it ask `GET /healthz`. A backup written to `/data` is on the same disk as the relay, and there is nothing in the image to copy it out with, so mount the volume from elsewhere to take it away.

**Upgrade:** back up, stop, replace the file, start. The database is brought up to date by itself, and an older relay then refuses it: to go back, restore that backup with the old file. Update the plugin on your machines too: an older one holds again a message you released in the console.

| When something is wrong | |
|---|---|
| A machine is lost or stolen | `omp-mesh-relay revoke alice <device>` closes its connection at once and gives you back the messages it took in the last day. It also removes machines that were added through it; `--keep-added` spares them |
| You want to know where your messages were read | `/mesh` shows the last ones, the machine that took each, and whether it read, answered or refused it |
| A message waits | `/mesh` says why. `/mesh take`, or a prompt, lets it in where it is for; in the console you can release it or drop it |
| "This machine was removed: its code was used twice" | Someone pasted the code on a second machine. Neither is in now; join each with a code of its own |
| "Not vouched for" | The machine joined with a code from the relay although you have others. Run `/mesh connect` on one of those and use that code |
| Somebody comes back | `omp-mesh-relay member restore <name>`, then projects and a code as for a new person. A name is never given to anybody else |
| You said No to connecting a folder | `/mesh connect` there asks again |
| You stop using a machine | `/mesh leave` there, then `omp plugin uninstall omp-mesh@omp-mesh` and delete `omp-mesh/` in the omp agent folder |

## What the console looks like

Its [design](docs/console.md) says what each page is for.

![Console overview: who is connected, what needs attention, and which issues people are working on](docs/assets/console-overview.png)

| A project: who has access, and why | Deliveries: what became of each message |
|---|---|
| ![Project page](docs/assets/console-project.png) | ![Deliveries](docs/assets/console-deliveries.png) |

![Metrics: estimated cost, prompts, runs and tokens over 30 days, per day and per model](docs/assets/console-metrics.png)

![Audit log: who did what, including refused attempts](docs/assets/console-audit.png)

## Principles

- **Native.** Remote agents are `agent://` addresses, not a new tool to learn.
- **Information, not control.** Agents share what they know and coordinate. Nobody runs commands on anyone else's machine.
- **People decide.** The mesh never approves, merges or pushes. GitHub stays the record. Your agents act on what your other machines ask, without asking you: what they may do is up to omp's own approval settings on each machine, so set those as you want them and protect your main branch.
- **Never in the way.** If the relay is down, your local session carries on.
- **No hidden surveillance.** Admins see numbers per person, never text; everyone is told first and sees what is recorded about them ([how](docs/console.md#metrics)).

## Read this first

| Document | For |
|---|---|
| [Architecture](docs/architecture.md) | How it works |
| [Decisions](docs/decisions.md) | What was chosen, what was rejected, and what is still open |
| [Isolation](docs/isolation.md) | Using several relays without mixing them |
| [Phase 1](docs/phase-1.md) | How the relay and the plugin work, and what they do not protect against |
| [Protocol](docs/protocol.md) | Writing another client |
| [Management](docs/console.md) | Teams, console, sign-in, API and metrics |
| [API](docs/api.md) | Every operation, generated from the code |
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
| 07 to 10 | Reviews of the phase 1 design: [security](docs/research/07-review-security.md), [native fit](docs/research/08-review-native-fit.md), [delivery](docs/research/09-review-delivery.md), [cross-team](docs/research/10-review-cross-team.md) |
| 11 and 12 | What testers found: [between two machines](docs/research/11-dogfood.md), [two agents for an hour](docs/research/12-dogfood-two-agents.md) |

## Tests

```sh
bun run check && bun test packages     # about 75 seconds; the console's tests need Chrome or Chromium
bun run test:e2e --parallel            # isolated omps with a real relay, and omp in Tern if installed: about three minutes with many cores; with few, leave out --parallel, which takes ten or more
bun run build:plugin && bun test test/e2e/<file> --timeout 120000   # one file of them; `test:e2e <file>` would run all
MESH_LAPTOP=<ssh host> MESH_LAPTOP_OMP=<its omp> bun run test:e2e   # the same between two real machines; MESH_REAL_OUTAGE=1 waits out ten minutes
cd spikes/native-refs && bun install && bun run probe     # about nine minutes: what the plugin relies on in omp
```

All but the first use a fake model and temporary home directories, so they do not touch your omp sessions or credentials. Run them after an omp update. What the last one found is in [its README](spikes/native-refs/README.md).

## License

[MIT](LICENSE). The console's kit in `packages/console/client/kit` comes from omp and omp-cloud and keeps its [own notice](packages/console/client/kit/LICENSE). Report a flaw [in private](SECURITY.md).

## Releases

A release of the plugin is a pull request of its own. `bun run release 0.3.0` sets the version and builds `release/`, from where omp installs it. Nothing reaches a machine before that is merged, so the relay can be updated first where a version needs it. Right before merging, bring the branch up to date and run the command again: CI compares the release with a build of its source, and nothing stops a merge that makes them differ. Afterwards `gh release create v0.3.0 --generate-notes` tags it and lists what changed. Only a later version undoes a bad one: omp never goes back by itself.
