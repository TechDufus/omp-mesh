# The console

Open the relay's web console, sign in, and find what each page is for.

The console is part of the relay and served on the same port. It shows who is connected, projects and who has access and why, machines, what became of each message, numbers and an audit log. It never shows the text of a message.

## Open it the first time

On the machine the relay runs on:

```sh
omp-mesh-relay console alice
```

It prints a link. Open it and press **Sign in**. The link works once, for one minute. On a relay without an owner, `alice` becomes the first one.

- Give the same `--dir` as for `serve`, and run it as the same user.
- The link opens at the `--public-url`. Without one it opens only on the relay's own machine, unless the relay listens on one network address.
- In a container, run it from outside: `docker exec <container> omp-mesh-relay console alice`.

Later, `omp-mesh-relay console` without a name prints a link for the first owner.

## Signing in

| Way | For | Needs |
|---|---|---|
| One-time link | Owners | A shell on the relay's machine |
| GitHub | Everyone who was let in | Sign-in set up by an owner |
| Passkey, as well | Owners and admins | A passkey registered once |

### The one-time link

It needs no GitHub and always works for owners. It is the way back in when something else is broken.

### GitHub

An owner sets it up under **Settings**: register a GitHub App from there, or enter one that exists. The relay needs a public https address for this, unless only its own machine can reach it.

| Who may sign in | How |
|---|---|
| Members of one organization | The app belongs to the organization, with the one permission *Members: read* |
| Accounts you invite | An admin invites a GitHub username. The app must be public, so that GitHub lets outsiders authorize it |
| Both | Both of the above |

To invite, use the **People** page or the command line:

```sh
omp-mesh-relay invite --github bob --project web-app --ends 2027-06-30
```

It prints an address to send to the person. The address by itself grants nothing: they sign in with that GitHub account. `--project`, `--team` and `--ends` are optional.

Someone let in for the first time is a member with no projects, except those of the invitation.

With an organization, the relay compares its members every hour and suspends whoever left: their browser and machines are out at once. If an owner or more than three people would go together, it suspends nobody and warns, until an owner confirms. If GitHub cannot be asked for seven days, new connections of people who are let in only because they belong to the organization wait.

> **Tested:** Invite-only sign-in has been tested with real GitHub accounts. Organization-based sign-in and membership changes have only been tested against a GitHub stand-in.

#### Try member sign-in on loopback

Use only invented accounts and a fresh, private data directory. This simulates GitHub on your own machine; never point a shared relay at the stand-in or enter real credentials. Use separate disposable browser contexts for Alice and Bob so they do not share a sign-in.

1. From the [v0.5.0 source release](https://github.com/TechDufus/omp-mesh/tree/v0.5.0), run `bun install && bun run build:relay`. Start the seed in one terminal and leave it running:

   ```sh
   bun packages/relay/src/seed-github.ts --port 0
   ```

2. In another terminal in the same source directory, start the relay with the `http://127.0.0.1:<port>` URL printed by the seed in place of `SEED_URL`:

   ```sh
   dir=$(mktemp -d)
   printf 'Relay data directory: %s\n' "$dir"
   dist/omp-mesh-relay serve --host 127.0.0.1 --port 0 --dir "$dir" --github-url 'SEED_URL'
   ```

3. From another terminal, run `dist/omp-mesh-relay console alice --dir <data-directory>` with the same data directory and open its one-time link in Alice's browser context. This makes Alice the owner. One-time links are still owner-only; `console bob` will not sign in a member. Keep the fixture's sign-in and invitation links within the disposable browser exercise; do not save or share them.
4. In Alice's **Settings**, choose **Set up on GitHub**, **Continue to GitHub**, then **Create GitHub App** on the stand-in. In **People**, use **Add a person** to add `bob` without a project.
5. In **People**, choose **Invite a GitHub account**, look up `bob`, and select the existing `bob` under **Is this somebody added by hand?** Leave any project and team grant empty and invite. Open the invitation in Bob's separate browser context. Choose **Sign in with GitHub** and **continue as bob**. Bob's **My mesh** should show no projects.
6. When finished, stop both processes and remove the disposable relay directory and browser profiles.

### Passkeys

Owners and admins also confirm with a passkey on every relay others can reach. That is every relay except one on a loopback `--host`, without TLS, without `--behind-proxy` and without an https `--public-url`. Members never need one. Signing in with a one-time link counts as confirmed.

- Without confirming, an owner or admin has a member's rights: their own things only, and no join code.
- Passkeys work at the https `--public-url`, which needs a name and not a bare IP address, or at `http://localhost:<port>` on a loopback relay.
- The first passkey needs a one-time link, or a code an owner makes on your person page (it works once, for 15 minutes, for you only). A GitHub sign-in alone cannot set one up.
- Add and remove passkeys under **My mesh**.
- Lost it? Another owner removes it on your page and makes you a new code. The last owner uses the one-time link.
- Changing the name in the public address makes every passkey useless. Register new ones.

### How long a sign-in lasts

A sign-in ends after 12 idle hours, and after 7 days at most. Giving more access, making a key or a join code needs a confirmation from the last 15 minutes: a passkey, or a new sign-in where no passkey is needed. **My mesh** lists your signed-in browsers; end one or all others there.

## The pages

Press `g` and then the letter to jump to a page.

| Page | Who | Key | What it is for |
|---|---|---|---|
| Overview | admins | `o` | Who is connected now and what needs you |
| Metrics | admins | `m` | Numbers for people, teams, projects and the relay; compare and export |
| People | admins | `p` | Everyone; open a person for access and why, teams, machines and history |
| Teams | admins | `t` | Give several people the same projects |
| Projects | admins; members open theirs from My mesh | `j` | Repositories, who is on it, who is working now |
| Machines | admins | `c` | Every computer that joined. Remove one that is lost: it is disconnected at once, and so are those that joined with a code from it, unless you keep them |
| Deliveries | admins | `d` | Who wrote to whom, when, what became of it and why one waits |
| Audit log | admins | `a` | Who did what, refused attempts too. Export as JSON lines |
| Service keys | admins | `k` | Keys for scripts |
| Health | admins | `h` | The relay's state. Owners make backups here |
| Settings | admins; owners change | `s` | New projects, numbers, time zone, GitHub sign-in |
| My mesh | everyone | `y` | Your machines, projects, waiting messages, passkeys, browsers and numbers |

### My mesh

Access directly or through a team enables [encrypted direct messages](./concepts.md#messages-between-different-people) on supporting versions. Listing a project for everyone does not. A person keeps access until the last grant is gone; at that point even waiting messages stop. Text already delivered cannot be recalled.

- **Projects:** the list polls for changes. A grant or removal may take a few seconds to appear, or you can reload the page. The relay checks access on each request, independently of the list; it can refuse an already-open project link before the row disappears.
- **My machines:** remove one of yours, and with it those that joined with a code from it, unless you tick **Keep machines that joined with a code from this one**. **Connect a machine** makes a code for your very first machine, and is there only until you have one. For more, run `/mesh connect` on one you have. If you had machines before and removed them all, whoever runs the relay makes you a code with `omp-mesh-relay invite`; the page names the command.
- **My messages under way:** release one that waits for your agents, or drop one nobody has taken. Release cannot accept mail waiting in `/mesh inbox`. The sender is told that a person dropped it.
- **Everything recorded about you:** the same numbers an admin sees.

### Backups

A backup is written on the relay's machine, without message text. It cannot be downloaded from the console. See [back up, update, move](./operate.md).

## Who may do what

| | Member | Admin | Owner | Service key |
|---|---|---|---|---|
| Use the mesh, manage own machines, see own numbers | yes | yes | yes | no |
| See who is on their own projects, with role, GitHub username, how they came to it, and who is working now | yes | yes | yes | by scope |
| People, teams, projects, repositories, members' machines | no | yes | yes | by scope |
| Others' numbers, audit log, health | no | yes | yes | by scope |
| Make service keys | no | yes | yes | no |
| Change roles; act on an admin or owner | no | no | yes | no |
| GitHub sign-in, settings, backups, sign everybody out | no | no | yes | no |
| Other people's passkeys and GitHub accounts; delete a person's numbers | no | no | yes | no |

The last owner cannot be removed. Whoever has a shell on the relay's machine stands above all of this: the command line acts as an owner.

## Service keys

A key lets a script use the relay's API with only the rights you give it.

1. On **Service keys**, make one. Give it a name, its scopes and a lifetime: 90 days unless you choose 1 to 365.
2. Copy the secret. It starts with `ompm_sk_` and is shown once.
3. Send it as a bearer token.

```sh
curl -H "Authorization: Bearer $KEY" https://mesh.example.org/api/v1/people
```

Scopes are `read` or `write` for `people`, `teams`, `projects` and `machines`, and `read` for `deliveries`, `audit`, `health` and `metrics`. That example needs `people:read`.

A key can never act on an admin or owner, change roles, make a join code or see message text. It can still change what a team or project has, and with it what an admin on it reaches. It ends when its maker stops being an admin, unless another admin rotated it first, and after a restore from backup. **New secret** replaces its secret and starts its lifetime again, as long as it was made for. Every operation is in the [API reference](../../docs/api.md).

## Metrics

Numbers are counted only for connected conversations in repositories of the relay's projects, and not while a conversation [hides its branch and issue](./privacy.md#when-a-conversation-stops-showing-its-branch-and-issue). Each person gets a notice before the first number is sent, and `/mesh` shows today's.

| Recorded for each person, day and project | Never recorded |
|---|---|
| First and last activity, time with a conversation open | Prompts and replies |
| Conversations, prompts, runs and their time | Messages |
| Runs a message started or joined | File names |
| Tokens and estimated cost, by model | Commands |
| Tool calls and subagents, by kind | Branches and titles |
| Messages that waited or were refused, limits reached, secrets stopped | |
| How often you were on the same issue as somebody else | |
| omp and plugin version, system, machines | |

- Models are named as in omp's own catalog; any other counts as `other`, since a custom name could say too much.
- Cost is at list price. It is not your invoice.
- Counts of messages sent to and received from other people exclude messages between your own machines.
- Look at 7, 30 or 90 days, and export CSV.

**Per person or groups only.** An owner chooses under Settings. Per person, you see your own numbers and admins see everyone's. With groups only, nothing is kept per person, and what there is gets folded into sums of groups. This cannot be undone. A group of fewer than five then shows nothing. It is no wall against an admin who looks for one person: a day on which only one of a group worked is that person's day.

**How long:** by day for 13 months, then by month for 3 years. A person's numbers are deleted 90 days after they are removed, or at once by an owner. What they added to the sums of teams, projects and the relay stays, without their name.

In many places staff must be told about numbers per person, and in some a works council has to agree.
