# Configuration

Every setting of the plugin, the omp settings that matter here, and what configures the relay.

Project access enables encrypted direct messages between people on supporting versions. No contact list or separate profile is required. See [cross-account mail](#cross-account-mail) before upgrading.

## The plugin's files

Everything is in `omp-mesh/` in the omp agent folder. That folder is `~/.omp/agent`, or `~/.omp/profiles/<name>/agent` under `--profile <name>`.

| File | Holds |
|---|---|
| `relays/<relay key>/relay.json` | What this machine knows about one relay it joined |
| `relays/<relay key>/device.key` | This machine's private key, readable by you only |
| `relays/<relay key>/peer-mail.key` | This device's private encryption key for project messages, created automatically |
| `relays/<relay key>/peer-trust.sqlite` | Remembered device identities for each person on this relay |
| `relays/<relay key>/peer-wakes.sqlite` | Device-local wake counts and replay IDs, never message text |
| `relays/<relay key>/catalog.json` | The relay's signed list of projects and repositories |
| `relays/<relay key>/journal/` | What became of each message this machine took. No text |
| `relays/<relay key>/numbers/` | Counts not yet confirmed by the relay |
| `sessions.json.d/` | Each conversation's relay and project restrictions |
| `public.json` | Which repositories are public, remembered for a while |
| `join-code` | The last code made here, for ten minutes |
| `joining-<code>.key` | A key kept only while a join has had no answer |
| `live/` | Which conversation each running omp shows |

## relay.json

One per relay. The plugin writes it. Add settings to the existing object and restart omp afterwards.

| Setting | Type | Default | Effect |
|---|---|---|---|
| `maxRunsPerHour` | whole number from 1 | not set: no limit | How many runs messages from your own agents may start or join in an hour, in each conversation on this machine |
| `profile` | string | not set | omp connects to this relay only when it runs under this profile |
| `daemonDir` | absolute path | not set | omp connects to this relay only when its `OMP_DAEMON_DIR` is this folder. `~` is not expanded |

```json
"maxRunsPerHour": 60,
"profile": "work",
"daemonDir": "/srv/omp/work-daemon"
```

### maxRunsPerHour

This setting applies to your own agents. Other people's messages have [fixed limits](#fixed-limits).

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

[Upgrade the relay first](./operate.md#update-the-relay), then [update the plugin](./machines.md#update-the-plugin) for inbox support on both sides and `/restart`. Older plugins cannot receive these messages. Nothing falls back to plaintext.

1. An admin gives both people access to the same project, directly or through a team. Existing grants count. Listing a project for everyone does not.
2. Join normally with `/mesh connect <code>` on a new machine. An enrolled machine reconnects by itself. The plugin exchanges signed public keys automatically. `/mesh identity` shows the public keys for diagnostics and recovery. Existing profile and daemon restrictions still apply.
3. Start a fresh conversation with `/new` in a checkout whose **every remote** belongs to the shared project. Check `Project messages` in `/mesh`. `read agent://peers` lists verified addresses alongside your own agents.

If several projects match, the first exchange with another person limits the conversation to that project. A hold, a read outside the project or an unrelated transcript can block further project messages. Start fresh to change contexts. Your own machines can still exchange messages.

The plugin must be able to verify the session's settings. Use the defaults `memory.backend: off` and `autolearn.enabled: false`. Check the active model and any fallback models, including their thinking settings. Custom `compat.extraBody` fields that add tools or outside context prevent project messages. Generation settings such as temperature are fine. After correcting settings, start a new conversation. Local tool approvals do not change.

A paused run, queued work, plan mode and a prompt being submitted all keep the agent from taking project messages. If a message is already queued to wake it, terminal and RPC input can wait up to three seconds to keep that wake separate from your prompt. If a host skips that wait or the wake stalls and your prompt gets there first, omp can still show a message card. The plugin keeps that message out of the model's context, even on resume. Your prompt goes through unchanged. The sender sees **unconfirmed** and the wake still counts against the limit.

The authenticated relay introduces each person's first vouched machine. Your machine [remembers that identity](./privacy.md#how-machines-prove-who-they-are) across projects on this relay and requires signed endorsements for further devices. On upgrade, a previously pinned identity takes precedence over a new introduction. A verified project address stays writable even when the person is offline. A name without a verified address does not.

If either person loses the last direct or team grant, new and waiting messages stop. Restoring access does not reset remembered identities or revive old messages. Removing a machine does not recall delivered text or redirect mail addressed to its exact conversation. If no trusted machine remains, use [identity recovery](./operate.md#recover-a-contact), not a new grant or a deleted trust file.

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

The plugin asks about setup and when you explicitly [recover a contact](./operate.md#recover-a-contact). Receiving a message never asks you to approve it.

| Question | Asked | A "No" means |
|---|---|---|
| `Join mesh.example.org as alice?` | When you paste a code | Nothing is joined |
| `mesh.example.org now also covers github.com/acme` | When you open a repository of an owner the relay added later, or with your next prompt in a connected conversation | This machine stays silent in that owner's repositories |
| `Connect this folder to the mesh?` | When a folder's remotes belong only partly to the relay | That folder does not connect |
| `Trust a replacement for bob on mesh.example.org?` | When you run `/mesh recover` with matching replacement keys | The replacement is not trusted |

To reconsider a folder or repository owner, run `/mesh connect` in the folder, in a conversation that is not connected. In a connected one it makes a join code.

## Environment variables on your machines

| Variable | Effect |
|---|---|
| `NODE_EXTRA_CA_CERTS` | File of the authority that signed the relay's certificate, for a certificate of your own. Set it before omp starts |
| `OMP_DAEMON_DIR` | omp's daemon directory, compared with `daemonDir` |

The plugin reads git's configuration, with git's own environment variables, to tell what a folder belongs to. It does not run git there.

## omp settings that matter

### Approvals

Your [inbox choices](./commands.md#mesh-inbox) decide whether a message can reach your agent. After acceptance a verified project message can wake an idle agent. It grants no tool permissions. The agent decides what to do with the approvals omp has there. **omp's default, `yolo`, asks for nothing.**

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
| `--no-update-check` | off | Turns off checks for newer omp-mesh releases |
| `--update-url <url>` | GitHub Releases API | Custom release endpoint URL, for a mirror or local testing |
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
| Check for newer omp-mesh releases automatically | on (packaged builds) | Checks GitHub Releases once a day for a newer version tag; sends no relay data. Turn off here or with `--no-update-check` |

## Fixed limits

These are not settings.

| Limit | Value |
|---|---|
| Body of one message | 32 KiB including encryption overhead, and 64 KiB for the whole frame |
| A message nobody has taken expires after | 24 hours |
| Project messages from another person can wake | An idle agent only, when the message is less than 10 minutes old and at most 30 hops from a person's input |
| Wakes from another person | 6 per sender in 10 minutes, 30 from all other people per hour. The receiving machine checks across conversations on this relay, in addition to the relay's limits |
| Messages sent per minute | 120 by a conversation, 300 by a person |
| Messages under way at once | 500 and 8 MiB for each person |
| Text one prompt brings in | 64 KiB |
| Machines for each person | 16 |
| A join code | works once, for 10 minutes |
| Claims | 10 for each conversation, 20 paths in one call |
