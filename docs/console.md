# Management: teams, API, console, metrics

Status: **step A, the console, the metrics and sign-in with GitHub are built**. Invite-only sign-in has been tested with real GitHub accounts. Organization-based sign-in and membership changes have only been tested against a GitHub stand-in. Missing from A: asking for access, teams that follow a GitHub team, and "Start over". Decisions D45 to D50. Corrected after two reviews (access, data and API). Builds on [phase 1](phase-1.md) and replaces the console part of [the research](research/05-console.md) where they differ.

## In short

- People sign in with GitHub, as members of one organization or as accounts an admin invited. Nobody hands out join codes by hand any more.
- People get into projects directly or through a team. Only admins change that. Either grant authorizes encrypted direct messages between project members on supporting clients. Neither a role nor a console sign-in does.
- Project access permits contact, not automatic wake. Only the recipient manages allowances and device settings in omp's `/mesh inbox` (D64). A console release cannot accept a message for them.
- One HTTP API does everything. The console, the command line and scripts use the same operations, checks and audit log.
- Admins see many numbers per person, and never the text of a message.

## Who may do what

| | Owner | Admin | Service key | Member |
|---|---|---|---|---|
| Use the mesh; connect and remove their own machines; see their own numbers | ✓ | ✓ | | ✓ |
| See who is on their projects | ✓ | ✓ | by scope | ✓ |
| Members, teams, projects, repositories, members' machines | ✓ | ✓ | by scope | |
| Metrics, audit log, relay health | ✓ | ✓ | by scope | |
| Make service keys | ✓ | ✓ | | |
| Roles; anything about an owner or admin; sign-in, backups, retention | ✓ | | | |

Every operation has a rule for the caller **and** for whom it is done to. The last owner cannot be removed. Whoever has a shell on the relay's machine stands above this: the command line acts as owner, makes the first one, and is the way back in.

```mermaid
flowchart LR
  GH[GitHub organization] -->|may sign in| P[Person]
  GT[GitHub team, not built yet] -.->|keeps in step| T
  P -->|member of| T[Team]
  P -->|directly| J[Project]
  T -->|has access to| J
  P --> M[Machines]
  J --> R[Repositories]
```

- **Access** is the sum of a person's own membership and that of their teams. The console shows every reason: "through team platform", "added by Alice". Taking one away leaves the other.
- Whatever changes access (a person, a team, a project, GitHub) goes through one function: it compares who had access before and after, in one transaction, and ends only what was really lost. Then waiting messages are refused, the right to reply ends, and open connections learn it at once.
- **A team may follow a GitHub team** (not built yet), by its id. GitHub's list includes child teams, so the console shows who that would be before it is linked. If the team cannot be read, it freezes and an admin is told; it is never emptied.
- **A new project is visible only to those on it.** An admin can list it for everyone. This reveals its name and repositories, not who is on it, and grants no messaging rights.

## Signing in

Sign-in is through a **GitHub App**. The first owner opens the console with a one-time link printed by the relay's command line, and registers the app from Settings by GitHub's [app manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest), or enters one by hand. It has no webhook and no access to code. Two ways in, either alone or both:

- **Members of one organization.** The app is the organization's and installed on it, with one permission: *Members, read*.
- **Invited accounts.** An admin, or a service key with `people:write`, invites one GitHub account by its username, with projects, teams and optionally an end date. The relay looks the account up, asks to confirm it, and keeps its numeric id: a renamed account stays the same person, and a username somebody else takes over later gets nothing. The link sent along grants nothing. Without an organization the app is the owner's own, with no permission and no installation.

As soon as accounts can be invited the app has to be public, because GitHub [lets only the owning organization's members authorize a private one](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private). Public means that anybody may press the button; who is neither invited nor a member is refused and leaves only an audit entry. Installing the app elsewhere gains nothing: the relay keeps the organization's numeric id and asks for the installation on exactly that organization, never taking it from an address.

1. The browser goes to GitHub and back, with PKCE and a `state` that is bound to this browser and works once, for ten minutes.
2. The relay asks with the app's own token whether the membership is `active`, compares the organization's **numeric id**, and throws the person's token away.
3. A person is found by GitHub's numeric id and nothing else. An unknown account that is let in becomes a new person: role member, and no projects but those of an invitation. A name ever used gets a number. Someone who exists already links their account while signed in, or an owner does it for them, never by an equal name. One account is one person.
4. Every hour the relay compares the organization's members. For each one missing it asks GitHub again about that person, and only a clear "not a member" suspends. It stops and warns instead if an owner or more than three people would go, until an owner confirms, and changes nothing if GitHub does not answer, answers oddly, or the app lost its access. Invited accounts are not compared: an invited person stays when they leave the organization.

**Suspended** has reasons that are lifted each on their own: *by an admin*, *not in the organization*, and *invitation ended*, from its day in the relay's time zone until an admin extends it. So the hourly check never undoes an admin, and it never suspends the only owner. A suspended person's browser and machines are out at once, their unread messages are withdrawn, and their machines stay known: when the reason goes, they come back by themselves.

If GitHub cannot be asked for 7 days, new connections of people who are here as members only wait; open ones go on. After a backup is restored nobody comes in through GitHub until one comparison has succeeded, and invitations, links and end dates taken away since the backup stay taken away. The one-time link always works, for owners.

The app's **secrets** (client secret, private key) are in `github.json` in the data folder, readable by the relay's user only: in no database, answer, log or backup, so that a copy of a backup cannot speak as the app. A relay moved to another machine needs them entered again; links and invitations come back with the database.

The browser may be at the public address, or on a plain loopback relay at `http://127.0.0.1:<port>`. `serve --github-url https://github.example.org` uses a GitHub Enterprise Server.

**Sessions:** a random cookie (`__Host-` and `Secure` behind https, `HttpOnly`, `SameSite=Lax`, named after the relay's key, so that two relays on one host do not sign each other out), new at each sign-in, stored as a hash, 12 idle hours or 7 days, checked against the person's state on every request. Everybody sees their signed-in browsers and can end one or all others; an owner can end everybody's. Giving somebody more rights, making a key or a join code needs a sign-in younger than 15 minutes. Taking rights away never does. The connection for machines ignores cookies.

### Passkeys

Whoever takes over an owner's or admin's GitHub account does not get the mesh: owners and admins also confirm with a **passkey** (WebAuthn). Members never need one. Until they confirm, their session has a member's rights only, checked in the one place every operation passes, and it cannot make a join code, so no machine can be joined in their name. Confirming gives the session the rights of their role under a new cookie; "within 15 minutes" then means confirmed within 15 minutes, which covers giving access and rights, keys, lifting a suspension, restoring, inviting and changing sign-in.

**Where it is required:** everywhere but a plain loopback relay (loopback `--host`, no TLS, no `--behind-proxy`, no https `--public-url`), where it is optional. No setting turns it off. Passkeys work at one address with a name: the https `--public-url`, or `http://localhost:<port>` on a plain loopback relay, never a bare IP. A relay that needs them and has no such address says so when it starts: owners then have their rights only through the command line's link, admins not at all, and it answers to no loopback name from a browser once it has an https public address.

**The first passkey is the weak moment**, so a sign-in with GitHub alone never registers one. It takes the command line's one-time link, or a code an owner makes on that person's page, hands over outside the mesh, and which works once, for 15 minutes, for that person only. Further ones need one of the person's passkeys, confirmed just before, or the link.

**Lost:** another owner removes it on the person's page, which ends that person's sessions, and makes a new code; the last owner uses `omp-mesh-relay console`. Removing a person drops their passkeys.

**Checks:** the steps of [WebAuthn Level 3](https://www.w3.org/TR/webauthn-3/) §7.1 and §7.2 with WebCrypto: a random challenge used once, within five minutes, by the session it was given to; the exact origin and RP id; a user the authenticator verified; ES256, EdDSA (Ed25519) or RS256; a signature counter that has counted must go on. No attestation is asked for. The relay keeps public keys only, so a backup holds nothing that signs; a removed passkey stays removed after a restore. **Changing the public address** leaves every passkey behind: `serve` says so, Settings shows it, owners get in with the link and admins with a code.

Service keys and machines are unaffected; making or rotating a service key takes the passkey.

Later through the same table: OIDC for Google, Microsoft and Okta.

## Connecting a machine

"Connect a machine" makes a code for the first machine a person ever had, and only for themselves: an admin who could make one for somebody else could speak as them. Later machines take a code from one that is in, or from the command line when none is left. Whoever stole a browser session could otherwise remove every machine and join their own. The join prompt names the person, "Join as alice?", so that a code slipped to you by somebody else is noticed.

- **The first machine ever** is trusted because GitHub said who they are.
- **Further ones** need `/mesh connect` on a machine that is already in, as today (D40). Until such a machine vouches, a new one gets no messages and does not appear to others. So a stolen browser session cannot collect anybody's mail.
- **Start over**, when all machines are lost: refused while one of them was connected in the last day. It gives back nothing, so waiting messages are lost, and other people's machines treat it as a new person until their owner agrees.

## Metrics

Owner's decision (D45). Three lines keep it honest:

- **Only the mesh's own conversations count**: connected to this relay, in repositories of its projects. While a conversation is held because it read something private, it reports nothing.
- **Never text**: no prompts, messages, file names, commands, branches, titles. Tools are counted by a fixed list of kinds and models by omp's public names, since a tool or model named after a client would be text too.
- **Everybody sees what is recorded about them**, the same numbers an admin sees. A notice says so before the first number is sent, also to those who joined earlier, and `/mesh` repeats it.

| Per person, day and project | What it is, and is not | Step |
|---|---|---|
| First and last activity; time with an open conversation | From typing and work, not from an open laptop. Not working time | B |
| Conversations, prompts received, runs, time a run was open | The main agent's; waiting for an approval counts as open | B |
| Tokens in, out, cached, by model | Of calls omp reports. The advisor's cannot be seen | B |
| Estimated cost | At list price, with the number of calls that have none. Not the invoice | B |
| Tool calls and subagents, by kind | Shells inside `eval` are not seen | B |
| Runs a message started; runs a message joined | The second is an upper bound: a run cannot be split | B |
| Held, refused, limits reached, secrets stopped | One number for "held", without the reason, which would tell of private work | B |
| omp and plugin version, system, machines | | B |
| Messages sent and received; got a reply; expired; with whom, as counts | Only between different people | C |
| Time to a reply, automatic ones apart | In coarse steps, so medians are approximate | C |
| Same issue as somebody else | Guessed from branch names | C |

**Views** for a person, a team, a project and the relay: 7, 30 or 90 days, against the period before, tables that sort, charts, CSV, API. Whoever is no admin sees only their own numbers.

**The switch:** per person, or groups only. "Groups only" stops the collection per person and folds what there is into the sums of groups; it does not merely hide it, and it cannot be undone. Groups of fewer than five then show nothing, to admins either. That does not hide a person from an admin who looks: a day on which only one of a group was at work is that person's, two groups one person apart differ by their numbers, and a team or project that has grown to five also shows what was recorded while it was smaller.

**How it is counted.** The plugin adds up each model reply as it ends, plus omp's own records of background calls, and never session totals, which count forks and subagents twice. Every omp process numbers its batches, writes each to a file, and repeats it until the relay confirms, so a lost connection neither loses nor doubles anything; a crash loses at most a minute. A conversation on several projects counts once in every sum but the projects' own. The relay has one time zone, chosen at set-up.

**How long:** days for 13 months, then months for 3 years. A person's numbers are deleted 90 days after they leave, or at once by an owner; sums of groups stay.

> Before other people join: in many places staff must be told about per-person numbers, and in some a works council has to agree. The docs include a sheet to hand them: every number, its source, who sees it, how long it stays.

## Messages stay private

- No page, API or export returns a message body. Admins see sender, recipient, project, time, state and a rough size.
- A body, its hash and its signature are erased 24 hours after sending, whatever became of it, also from the file's free space. The row without text stays for 30 days, so that a repeat is still recognised.
- Between one person's own machines the relay and TLS proxy can read the text. Between different people the plugin seals it to verified devices before sending. The relay is trusted to introduce the first device of each member and enforce membership and revocation.
- This gives up message search and reading threads in the console, which D13 wanted.

## API

`https://<relay>/api/v1`, JSON, with the session cookie or `Authorization: Bearer ompm_sk_…`.

| Resource | Operations |
|---|---|
| `/me`, `/me/machines`, `/me/codes`, `/me/metrics` | Own profile, machines, a join code, own numbers |
| `/me/deliveries`, and below `/{id}` | Own messages, never text; `release` one that waits for your agents, or drop one nobody has taken. Signed-in people only, no key; both are in the audit log. Whoever was picked for your `anyone@` question is not named until they answer |
| `/people`, `/people/{id}` and below it `/machines`, `/access`, `/metrics` | List, invite, link, rename, suspend, restore, delete |
| `/teams`, and below `/members`, `/projects` | Create, change, delete; who; which projects. Not built yet: `/github`, the GitHub team it follows |
| `/projects`, and below `/repositories`, `/people`, `/teams`, `/access` | Create, change, open or hide, archive, delete; `/access` lists everyone and why |
| `/access-requests` | Ask, approve, decline |
| `/machines/{id}` | See, remove |
| `/deliveries` | Who, when, state, and for one that waits: which rule holds it, since when, for whom; never text |
| `/metrics/people`, `/teams`, `/projects`, `/relay` | `from`, `to`, `group_by`, `format=csv` |
| `/keys` | Create, list, rotate, revoke |
| `/audit` | List with filters, export as JSON lines |
| `/health`, `/backups`, `/settings` | State; make a backup and see its age, never download it; sign-in, retention, switches |

- **Ids** stay the same when names change. **Errors** follow RFC 9457 with a fixed `code` and what to do.
- **Repeats:** the id of a new thing is the caller's `Idempotency-Key`. A repeat returns the same thing, without its secret.
- **Two admins:** a change names the `version` it saw (`If-Match`); if somebody was faster it fails. A version rises with everything a confirmation rests on: a person's with their projects, teams, role, suspension, linked account and machines; a project's with its people and repositories; a team's with anything about its people and projects. So every removal names one. Adding one person, project or repository needs none.
- **The person on the page:** the console says whom it shows (`x-mesh-person`); if the browser's session is meanwhile somebody else's, the relay refuses, reads included. A download link carries no such header.
- **Nothing in an address speaks:** how a visit to GitHub ended is kept for that browser and told once, by `session.visit`.
- **Not allowed and not there** look the same (404) wherever the caller may not know which. That holds for lists, counts, numbers and old entries too: a project you lost is "a former project".
- **Keys** have a name, scopes per resource (`people:read`, `people:write`, …), 90 days by default and at most a year, and are stored as a hash. A key can never touch admins or owners, change roles, make a join code, or see a message. When its maker stops being admin it ends, unless another admin took it over.
- **One table of operations**, plain data without logic: path, role, rule for the target, scope, input, output, one sentence. A missing handler does not compile. The console's client, the OpenAPI file and the reference page come from it, and a test fails when they differ. The command line's commands map to the same operations.
- **Heavy work** (reports, exports, backups) runs beside the server with its own read-only connection, so that it never holds up a message.

## Console pages

| Page | For | Shows |
|---|---|---|
| Overview | admin | Who is connected, activity, what needs attention: requests, failing deliveries, old plugins, GitHub trouble, backup age |
| People, person | admin | Table with numbers; one person: access and why, machines, trends, audit |
| Teams, team | admin | Members, projects, numbers |
| Projects, project | admin, its members | Repositories, people, who is on which issue now; numbers for admins |
| Metrics | admin | Everything, compared and exported |
| Deliveries | admin | What became of each message and why one waits; your own can be released or dropped there |
| Machines, audit, keys, health, settings | admin, owner | |
| **My mesh** | everybody | My machines, connect one, my messages under way (release or drop), my projects, ask for access, everything recorded about me |

Part of the relay's one file. It looks and handles like omp's own `/stats` (MIT, parts taken from there), with darker small text and chart colors where omp's miss WCAG AA; `g` and a letter jumps to a page. Keyboard, phone, light and dark, WCAG AA; state is never shown by color alone.

## What an attacker gets

| If they have | They get | What limits it |
|---|---|---|
| The address | The sign-in page, whether GitHub is on and the organization's name, the console's files, `/healthz` | Every other operation refuses before reading its input; requests, sign-ins and unidentified connections are limited per address and in all |
| An invited or member account | Their own pages; the names and repositories of open projects; the people of their own projects | New projects are hidden unless opened. Direct messages require a shared project and verified devices |
| A member's browser session | Their pages and numbers; can remove their machines | A code needs a fresh sign-in, and its machine gets nothing until vouched for |
| An admin's session | Members, projects, all numbers; can add themselves to a project | Audit log; members of a project are told of new ones; no text, no codes for others, no power over admins |
| An owner's session | Also roles and sign-in | Fresh sign-in; backups cannot be downloaded; the command line stays above |
| An owner's or admin's GitHub account | A member's view of them: their own pages, no join code, no admin or owner operation | The passkey, which GitHub does not hold; no first passkey without the command line or an owner's code |
| A service key | Its scopes, on members only | Expiry, last use shown, ends with its maker |
| The organization on GitHub | New sign-ins as anybody in it | Existing people's machines are unaffected; a new machine needs vouching; "Start over" shows |
| The relay's machine or a backup | Relay identity, grants and metadata; the running relay also has the last day's same-person text and could lie at first contact | Backups omit message bodies. A remembered signing key cannot be silently replaced; new devices require signed endorsements |

Also: `Origin` checks on every change and every live channel against the relay's configured public address, a strict content security policy, no third-party scripts, limits per address and account. The audit log has actor, what kind of thing it is (person, key, machine, relay, command line, stranger) with the person behind it, action, target, time, address and result, refused attempts too, and cannot be changed through the API. Nobody new is named like the relay, its command line or a stranger.

Behind a proxy with an https public address, everything comes through the proxy: a request without the public `Host` or without `X-Forwarded-For` is refused, logged and shown under Health, so that no misconfiguration quietly weakens a cookie.

**Backups** leave out message text, sessions and the GitHub App's secrets, which live in their own file. After a restore every session and service key is void, and nobody comes in through GitHub until one comparison has succeeded. Suspensions and lost roles are kept beside `revoked.json`, so an old backup does not undo them.

## Data

New: `identities`, `sessions`, `teams`, `team_members`, `team_projects`, `access_requests`, `service_keys`, `settings`, `usage_days`, `activity_days`, `exchange_days`, `usage_batches`. More columns on members, projects and audit, among them role, both suspensions and `version`. Only new tables and new columns, so a phase 1 file upgrades in place; tested with a real one and with an old backup.

A view gives the effective access. Everything that reads membership today reads it, except the few places that edit direct membership. Numbers do not reference projects or people by key, so that deleting one does not lose the rest.

SQLite stays (D5), with one relay on a local disk. Aim: 1,000 people, 500 projects, 2,000 open conversations. Measured with 13 months of numbers for them: 12 million rows, 0.6 GB; a report over 90 days takes 1 to 3.5 seconds beside the server and holds up messages for at most 30 ms. Deleting one person's numbers holds them up for 1.4 seconds.

## Order of work

**A. Access and API.** Roles, teams, effective access, suspension, keys, audit, the API with its reference, the command line on top; erasing text after a day. Signing in is a stand-in for now. *Done when* a test walks every operation as every kind of caller on every kind of target; ending access is seen on an open connection within a second and only where it is really lost; two admins cannot overwrite each other; phase 1 files and backups upgrade; the big database stays quick while a report runs.

The console's first pages come together with A: the command line prints a one-time link, valid for a minute, that opens the console as owner on the relay's own machine. It needs no GitHub and stays as the way back in.

**B. Sign-in, console, metrics.** *Done when* nobody outside the organization gets in and whoever leaves is out within the hour, against a stand-in for GitHub that also fails in every way listed above; a stolen session gets no message; a fork, a resume, a compaction, a side turn and twelve subagents each count once; private work sends nothing; browser tests cover every page; the same is then tried with a real GitHub organization.

**C. Between people.** Encrypted direct messages and trust on first use shipped in 0.4.0. The [team gate](roadmap.md#team-gate) covers rollout: upgrade the relay before the plugins.

**D. For a company to install.** License, released files, container image, updating the plugin everywhere, Kubernetes example, monitoring, scheduled backups and a restore drill.

**Docs** come with each step: getting started, for members, for admins, running a relay, GitHub sign-in, metrics and the sheet for staff, security, API reference, versions that fit together, limits, troubleshooting.

## Open

Answered by the owner: an admin may invite single GitHub accounts from outside the organization, with an end date. If GitHub cannot be asked, people go on for 7 days, then new connections wait. Numbers of someone who left are deleted after 90 days.

1. New projects visible only to those on them, until an admin opens them? *Built that way until the owner decides; a setting changes it.*
2. Under which license, and is it to be public? *Needed for step D, not before.*
