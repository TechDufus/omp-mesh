# Configuration

Every setting of the plugin, the omp settings that matter here, and what configures the relay.

The plugin needs no settings for your own machines. Cross-account mail is off unless you opt in on both endpoints.

## The plugin's files

Everything is in `omp-mesh/` in the omp agent folder. That folder is `~/.omp/agent`, or `~/.omp/profiles/<name>/agent` under `--profile <name>`.

| File | Holds |
|---|---|
| `relays/<relay key>/relay.json` | What this machine knows about one relay it joined |
| `relays/<relay key>/device.key` | This machine's private key, readable by you only |
| `relays/<relay key>/peer-mail.key` | This device's private cross-account sealing key, created by `/mesh identity` |
| `relays/<relay key>/peer-wakes.sqlite` | Device-local wake counts and replay IDs, never message text |
| `relays/<relay key>/catalog.json` | The relay's signed list of projects and repositories |
| `relays/<relay key>/journal/` | What became of each message this machine took. No text |
| `relays/<relay key>/numbers/` | Counts not yet confirmed by the relay |
| `sessions.json.d/` | Which relay each conversation has |
| `public.json` | Which repositories are public, remembered for a while |
| `join-code` | The last code made here, for ten minutes |
| `joining-<code>.key` | A key kept only while a join has had no answer |
| `live/` | Which conversation each running omp shows |

## relay.json

One per relay. The plugin writes it. Add settings to the existing object and restart omp afterwards.

| Setting | Type | Default | Effect |
|---|---|---|---|
| `maxRunsPerHour` | whole number from 1 | not set: no limit | How many runs messages may start or join in an hour, in each conversation on this machine |
| `profile` | string | not set | omp connects to this relay only when it runs under this profile |
| `daemonDir` | absolute path | not set | omp connects to this relay only when its `OMP_DAEMON_DIR` is this folder. `~` is not expanded |
| `peerMail` | array of contacts | not set | Exchanges sealed direct messages with pinned devices on one shared project, in a dedicated profile and daemon |

```json
"maxRunsPerHour": 60,
"profile": "work",
"daemonDir": "/srv/omp/work-daemon"
```

### maxRunsPerHour

- A message that starts a run and one that joins a running one count the same. Your own prompts do not count, and neither do progress notes.
- A message over the limit waits at the relay. It is tried again every minute, oldest first, and the sender is told. A prompt or `/mesh take` lets it in at once.
- Only this machine counts it. Set it on each machine where you want it.
- `"60"` with quotes, or any other value, sets no limit, and `/mesh` says so.
- `/mesh leave` deletes it with the folder.

### profile and daemonDir

To keep two relays apart, for example work and a private one, give one of them an omp profile and a daemon directory of its own:

```sh
OMP_DAEMON_DIR=/srv/omp/work-daemon omp --profile work
```

Install the plugin and join the relay in that omp. A profile has its own agent folder, and with it its own plugins, sessions, memory and relays, so the default profile never learns of this one. The daemon directory keeps local messages between omp sessions apart as well.

The two settings, added to the `relay.json` of that profile, then make sure of it: omp does not connect to the relay when it is started without the variable, and `/mesh` says why. Do not add `profile` to a relay you joined in another profile, or it can be used from nowhere.

### Cross-account mail

Use a dedicated fresh profile and daemon for this project, with both `profile` and `daemonDir` pinned above. Do not reuse a profile that has other relays or private conversations. To keep contexts apart, these conversations do not exchange mail with your other devices or with local conversations outside the project. Both accounts need explicit access to the same project. This is an opt-in path for a private rollout, not general team delivery.

1. In omp on each device, run `/mesh identity`. It displays that device’s public signing and sealing keys. Verify and exchange both keys directly through a trusted channel, not through the relay.
2. In that profile’s `relay.json`, add a `peerMail` array of contacts. For example, Alice adds `{"project":"web-app","member":"bob","key":"<Bob's signing key>","encryptionKey":"<Bob's sealing key>"}` as one array entry, and Bob pins Alice’s keys. All contacts in a profile must belong to the same project. Never copy a device’s private key.
3. Restart omp and open a **new** conversation in the shared checkout. Look for the contact in `agent://peers`, then use `write` to send text to their listed address.

A verified message may wake an idle agent directly. It does not choose or authorize tool calls; the recipient decides under their local instructions and approvals. No per-message confirmation is needed. Busy, stale, and rate-limited messages do not take over a turn. The relay can see routing and status but cannot read the message body. Remove the pin and restart to stop peer mail on that device; changing devices requires verifying and pinning its new keys.

### What the plugin writes

Do not edit these.

| Setting | Holds |
|---|---|
| `key`, `url` | The relay's public key and address |
| `member`, `device`, `deviceName` | Who you are there, and this machine |
| `owners`, `declined` | Repository owners you accepted and refused |
| `checkouts` | Your answers about folders that belong only partly to the relay |
| `trusted` | Keys of your own machines |
| `minted` | Codes made here and not used yet |
| `numbers` | What you were told the relay records |

A damaged file is reported, and that relay is then not there. Repair the JSON and restart omp, or [join again](./troubleshooting.md#the-settings-of-relay--are-damaged).

## Questions the plugin asks

The rest is set by answering. Every question is about setup; no message ever asks you anything.

| Question | Asked | A "No" means |
|---|---|---|
| `Join mesh.example.org as alice?` | When you paste a code | Nothing is joined |
| `mesh.example.org now also covers github.com/acme` | When you open a repository of an owner the relay added later, or with your next prompt in a connected conversation | This machine stays silent in that owner's repositories |
| `Connect this folder to the mesh?` | When a folder's remotes belong only partly to the relay | That folder does not connect |

To take back a "No", run `/mesh connect` in the folder, in a conversation that is not connected. In a connected one it makes a join code.

## Environment variables on your machines

| Variable | Effect |
|---|---|
| `NODE_EXTRA_CA_CERTS` | File of the authority that signed the relay's certificate, for a certificate of your own. Set it before omp starts |
| `OMP_DAEMON_DIR` | omp's daemon directory, compared with `daemonDir` |

The plugin reads git's configuration, with git's own environment variables, to tell what a folder belongs to. It does not run git there.

## omp settings that matter

### Approvals

A message from your other machine can wake an idle agent, which then works with the approvals omp has there. **omp's default, `yolo`, asks for nothing.**

| `tools.approvalMode` | An agent woken by a message stops to ask |
|---|---|
| `yolo` (default) | Never |
| `write` | Before commands and other actions that execute |
| `always-ask` | Before writing files and before executing |
| `always-ask-cached` | The same, but it can remember what you allowed for files |

```sh
omp config set tools.approvalMode write
```

An agent woken while you are away waits at the prompt until you answer. omp also has per-tool rules (`tools.approval.<tool>`) and `tools.restrictedFolders`, folders where every action needs approval in any mode.

### Plugin updates

| `marketplace.autoUpdate` | Effect |
|---|---|
| `notify` (default) | Looks when omp starts. Only writes to omp's log: you do not see it |
| `auto` | Installs new versions by itself when omp starts. It looks at most once a day |
| `off` | Does not look |

```sh
omp config set marketplace.autoUpdate auto
```

This setting counts for all your plugins from marketplaces. To update by hand:

```sh
omp plugin marketplace update omp-mesh
omp plugin upgrade omp-mesh@omp-mesh
```

Either way, type `/restart` in open omps: until then they run the old version. Updates come from the plugin's repository, never from the relay.

## The relay's options

These are options of `omp-mesh-relay serve`. The other commands are in [omp-mesh-relay commands](./relay-cli.md), and setup is in [run a relay](./relay.md).

| Option | Default | Effect |
|---|---|---|
| `--host <host>` | required | Address to listen on. Without TLS or `--behind-proxy`, only a loopback address is allowed |
| `--port <port>` | required | Port, 0 to 65535 |
| `--tls-cert <file>`, `--tls-key <file>` | none | Serve TLS itself. Both together. Read at start only |
| `--behind-proxy` | off | A proxy ends TLS in front of the relay |
| `--public-url https://host[:port]` | none | Where browsers and machines reach the relay. Used in join codes and by the console. `http://` only on loopback |
| `--time-zone <zone>` | this machine's | Which day a number belongs to. Taken at the first start |
| `--github-url <url>` | `https://github.com` | A GitHub Enterprise Server to sign in with |
| `--dir <directory>` | see below | Where the relay keeps its database, key and revocations. Every command takes it |

| Environment variable | Effect |
|---|---|
| `OMP_MESH_RELAY_DIR` | The data directory when `--dir` is not given. Else `~/.local/share/omp-mesh-relay` |

With `--behind-proxy` and an https `--public-url`, the proxy must pass the public `Host` on and add `X-Forwarded-For`. The relay refuses anything else, except `/healthz`.

Without `--public-url`, a relay behind a proxy or on a network address does not know where machines reach it: `invite` then needs `--url wss://…`, and the console cannot make a join code.

## Relay settings in the console

An owner changes these under Settings.

| Setting | Default | Effect |
|---|---|---|
| New projects visible only to those on them | on | Otherwise everyone on the relay sees a new project's name and repositories. Existing projects do not change |
| Numbers about people | per person | [Per person or groups only](./console.md#metrics) |
| Time zone | from the first start | Days already recorded stay as they are |

## Fixed limits

These are not settings.

| Limit | Value |
|---|---|
| Text of one message | 32 KiB, and 64 KiB once encoded for sending |
| A message nobody has taken expires after | 24 hours |
| Messages sent per minute | 120 by a conversation, 300 by a person |
| Messages under way at once | 500 and 8 MiB for each person |
| Text one prompt brings in | 64 KiB |
| Machines for each person | 16 |
| A join code | works once, for 10 minutes |
| Claims | 10 for each conversation, 20 paths in one call |
