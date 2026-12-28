# omp-mesh-relay commands

Every command and option of `omp-mesh-relay`, with defaults and an example of each.

## Common to every command

| Option | Meaning |
|---|---|
| `--dir <folder>` | The data directory. Else `OMP_MESH_RELAY_DIR`, else `~/.local/share/omp-mesh-relay` |
| `--help`, `-h` | Usage of the command, or of all of them |
| `--version`, `-V` | The relay's version |

`serve` runs the relay. The other commands ask the running relay through a socket in the data directory, so they run on its machine, as its user. `status` and `audit` also work while it is stopped, and `restore` only then. The others answer:

```text
no relay is serving /var/lib/omp-mesh; start it with `serve`, or name its directory with --dir
```

A command that fails prints why and exits with status 1. Names of members, projects, teams and machines have up to 24 small letters, digits and hyphens, and begin and end with a letter or digit. A member or machine cannot be called `main`, `me`, `all`, `peers`, `parent` or `anyone`.

## serve

```text
omp-mesh-relay serve --host <host> --port <port> [--tls-cert <file> --tls-key <file>]
  [--behind-proxy] [--public-url https://host[:port]] [--time-zone <zone>] [--github-url <url>]
  [--no-update-check] [--update-url <url>]
```

| Option | Default | Meaning |
|---|---|---|
| `--host` | required | Address to listen on. Without TLS or `--behind-proxy`, a loopback address only |
| `--port` | required | 0 to 65535. With 0, the system picks one and the log names it |
| `--tls-cert`, `--tls-key` | none | Certificate and key files. They go together, and are read at start |
| `--behind-proxy` | off | A proxy ends TLS. The client's address is taken from `X-Forwarded-For` |
| `--public-url` | none | Where machines and browsers reach the relay. `https://`, or `http://` on loopback, with a host and a port and no path. Join codes and console links use it |
| `--time-zone` | this machine's | Names the days of the recorded numbers. Chosen at the first start; change it later with `api settings.update` |
| `--github-url` | `https://github.com` | A GitHub Enterprise Server, for sign-in |
| `--no-update-check` | off | Turns off checks for newer omp-mesh releases (both automatic and manual) |
| `--update-url` | GitHub Releases API | Custom release endpoint URL, for a mirror or local testing |

```sh
omp-mesh-relay serve --host 127.0.0.1 --port 7440 --behind-proxy --public-url https://mesh.example.org
```

```text
2026-12-25T05:38:25.583Z serving ws://127.0.0.1:7440
```

It stops cleanly on SIGTERM and SIGINT. Only one relay can serve a data directory.

## console

```text
omp-mesh-relay console [<name>]
```

Prints a link that signs a browser in as an owner, once, within a minute. Without a name it is the first owner. On a relay with no owner, `<name>` becomes the first, and is created if new. Once there is an owner, `<name>` has to be one.

```sh
omp-mesh-relay console alice
```

```text
Opens the console as alice. It works once, within a minute.
http://127.0.0.1:7440/#link=…
```

The link starts with `--public-url` when that is https or the relay has TLS, else with a loopback address.

## invite

```text
omp-mesh-relay invite --member <name> [--url wss://host[:port]]
omp-mesh-relay invite --github <login> [--project <p>…] [--team <t>…] [--ends YYYY-MM-DD]
```

With `--member`, prints a code that joins one machine of that member, once, within ten minutes. The member must exist. `--url` is the address the machine will use. By default it is `--public-url`, or the loopback address of a relay that only its own machine can reach. A relay behind a proxy or on a network address, started without `--public-url`, needs it. It must be `wss://`, or `ws://` on loopback.

```sh
omp-mesh-relay invite --member alice --url wss://mesh.example.org
```

```text
ompm1:…@wss://mesh.example.org
```

If alice has machines already, a warning follows: a machine that joins with this code gets no messages and can send none while they are active. See [join every other machine](./machines.md#join-every-other-machine).

With `--github`, invites a GitHub account to sign in to the console; `--project` and `--team` can be given more than once, and `--ends` sets the last day of access. It prints an address to send to that person. It needs sign-in with GitHub set up, which is described under [The console](./console.md), and otherwise answers:

```text
sign-in with GitHub is not set up on this relay
```

## project

| Command | What it does |
|---|---|
| `project add <name> <remote…> [--hidden] [--open]` | Creates a project, or adds repositories to one |
| `project remove-remote <name> <remote>` | Takes one repository off a project |
| `project remove <name>` | Deletes a project and the messages sent for it |
| `project hide <name>` | Lists a project only to those on it |
| `project show <name>` | Lists it to everyone on the relay |
| `project list` | The projects and their repositories |

A `<remote>` is a clone URL. A new project is hidden unless you give `--open` or the relay's setting `new_projects_hidden` is off. Give at most one of `--hidden` and `--open`. On a project that exists, either changes it.

```sh
omp-mesh-relay project add web-app git@github.com:acme/web-app.git
omp-mesh-relay project add api https://github.com/acme/api --open
omp-mesh-relay project remove-remote api https://github.com/acme/api
omp-mesh-relay project remove api
omp-mesh-relay project hide web-app
omp-mesh-relay project show web-app
omp-mesh-relay project list
```

```text
web-app: github.com/acme/web-app (listed only to those on it; `project show` lists it to everyone)
api: github.com/acme/api
removed github.com/acme/api from api; no repository is left, `project remove api` deletes it
removed project api
web-app is hidden from whoever is not on it
web-app is listed for everyone on the relay
projects:
  web-app  github.com/acme/web-app
```

## member

| Command | What it does |
|---|---|
| `member add <name> [--project <p>…]` | Creates a member or grants direct project access. Give `--project` once per project |
| `member remove <name> [--project <p>…]` | Takes a member off projects. Without `--project`, removes them and their machines |
| `member restore <name>` | Brings a removed member back, with no project and no machine |
| `member role <name> <role>` | `owner`, `admin` or `member` |
| `member suspend <name>` | Puts a member out, and keeps their machines, until `member resume` |
| `member resume <name>` | Lifts a suspension |
| `member list` | Members, projects, machines and who is online |

A name is never given to anybody else, also after a removal. The only owner cannot be removed. Without `--project`, `member add` creates a new member with no project access and leaves an existing member unchanged.

Direct and team grants both authorize [project messages](./concepts.md#messages-between-different-people). Removing a direct grant does not end access if a team still gives it. Losing the last grant stops delivery, including waiting messages. `project show` and a change of role do not grant access.

```sh
omp-mesh-relay member add bob
omp-mesh-relay member add bob --project web-app
omp-mesh-relay member role bob admin
omp-mesh-relay member suspend bob
omp-mesh-relay member resume bob
omp-mesh-relay member remove bob --project web-app
omp-mesh-relay member remove bob
omp-mesh-relay member restore bob
```

```text
added bob with no project access
bob is on web-app
bob is an admin
bob is suspended
bob is no longer suspended
bob is off web-app
removed bob and revoked their devices
bob is a member again, with no project and no device: `member add bob --project <project>`, then `invite --member bob`
```

```sh
omp-mesh-relay member list
```

```text
members:
  alice  projects: web-app  devices: desk (online: alice@desk.2), laptop (online: alice@laptop.1)
```

A role other than `member` shows in brackets after the name, and a machine can be marked `revoked` or `not vouched for`.

## team

A team's members are on the team's projects. A team name is 1–24 characters: lowercase letters (`a-z`), digits (`0-9`) and hyphens. The first and last characters must be letters or digits. Names that look like audit labels such as `relay` or `cli` are reserved.

| Command | What it does |
|---|---|
| `team add <name> [--member <m>…] [--project <p>…]` | Creates a team, or adds members and projects to one |
| `team remove <name> [--member <m>…] [--project <p>…]` | Takes them off. With neither option, deletes the team |
| `team list` | The teams, their members and projects |

To give Bob access only through a team, start with a new member and leave out `--project` when adding him. Then give the team the project.

```sh
omp-mesh-relay member add bob
omp-mesh-relay team add code-review --member bob --project web-app
omp-mesh-relay team list
omp-mesh-relay team remove code-review --member bob
omp-mesh-relay team remove code-review
```

```text
added bob with no project access
team code-review: bob; projects: web-app
teams:
  code-review  members: bob  projects: web-app
took bob off team code-review
removed team code-review
```

## status

```sh
omp-mesh-relay status
```

```text
members:
  alice  projects: web-app  devices: desk, laptop (online: alice@laptop.1)
projects:
  web-app (hidden)  github.com/acme/web-app
teams:
open deliveries: 1
  37e78767-d358-4001-84b3-d27c172c1ad0  alice@laptop.1 → alice@web-app  pending  0s
```

Each open delivery shows its id, from, to, state and age. With the relay stopped, the first line is `the relay is not running`.

## audit

```sh
omp-mesh-relay audit
```

```text
2026-12-25T05:30:34.070Z  [cli]  people.create  alice
2026-12-25T05:30:38.357Z  alice's desk  enroll  e4a36706-8002-449a-92eb-7618653b53c2
2026-12-25T05:32:36.325Z  [cli]  revoke  alice's server
```

The latest 200 entries, oldest first. `[cli]` is the command line.

## revoke

```text
omp-mesh-relay revoke <member> <device> [--keep-added]
```

Removes a machine, and also those that joined with a code from it unless you give `--keep-added`.

```sh
omp-mesh-relay revoke alice laptop
```

```text
revoked alice's laptop
```

## backup

```text
omp-mesh-relay backup <file>
```

Writes the database, the relay's key and the revocations into one new file, without message text or sessions. The running relay writes the file, so the relay's user must be able to write there.

```sh
omp-mesh-relay backup mesh-backup.db
```

```text
backup written to <folder>/mesh-backup.db
It holds the relay's private key: keep it as safe as the data directory. `restore <file>` puts it back.
```

## restore

```text
omp-mesh-relay restore <file>
```

Puts a backup into the data directory. No relay may be serving it, it must hold no `relay.db`, and a `relay.key` in it must be the one of the backup. [Restore](./operate.md#restore) has the steps, also for a relay that runs as a service.

```sh
omp-mesh-relay restore mesh-backup.db
```

```text
restored into <home>/.local/share/omp-mesh-relay; start the relay with `serve`
Sessions and service keys of the backup are void. A machine or person removed, suspended or lowered in role since it was made stays so only if the newer revoked.json is in this directory. If it was lost, do those again.
```

## api

```text
omp-mesh-relay api <operation> [<json input>]
```

Runs an operation of the [HTTP API](../../docs/api.md) as the command line, which stands above every role, and prints the result. The input is `{}` by default. What belongs to a signed-in person, `me.…`, works only in the console.

```sh
omp-mesh-relay api settings.get
```

```json
{
  "new_projects_hidden": true,
  "metrics": "people",
  "time_zone": "America/Chicago",
  "version": 1
}
```

A change names the version it read:

```sh
omp-mesh-relay api settings.update '{"time_zone":"Europe/Berlin","version":1}'
```

## help and version

```sh
omp-mesh-relay help
omp-mesh-relay help invite
omp-mesh-relay --version
```

`help` prints every command, `help <command>` one command or group, and `--version` the version, such as `0.1.0`.
