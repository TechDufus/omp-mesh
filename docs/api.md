# API reference

Generated from the table in `packages/api/src/operations.ts` by `bun packages/api/generate.ts`; do not edit. The same operations in OpenAPI form are in [`packages/api/openapi.json`](../packages/api/openapi.json).

Everything is under `/api/v1`, in JSON. No operation returns the text of a message.

- **Who.** A browser signed in with the link of `omp-mesh-relay console`, or `Authorization: Bearer ompm_sk_…` with a service key. A change made with the cookie must carry the `Origin` of the relay's `--public-url` or of its own machine.
- **Roles.** `member`, `admin`, `owner`; each may do what those before it may. A service key needs the scope named, ranks below an admin and may never act on an admin or owner. **On** says whom an operation is done to: an admin or owner is changed only by an owner or themselves.
- **Fresh.** Marked operations need a sign-in younger than 15 minutes.
- **Versions.** A change marked `If-Match` names the version it saw, quoted, and fails if somebody was faster.
- **Repeats.** A new thing takes its id from the `Idempotency-Key` header. A repeat returns the same thing, without its secret; the same id for something else is refused.
- **The command line** runs any of these as `omp-mesh-relay api <operation> '<input>'`.
- **Numbers.** `from` and `to` are dates in the relay's time zone, both included; left out, `to` is today and `from` is `days` before it, 7 unless said. `previous` is as many days right before, summed in `before`. Days older than 13 months are kept as months, so a range that reaches into them starts with a whole one. With `format=csv` the answer is a CSV table with the JSON's names as columns; `group_by` says what a report's rows are.
- **Whose numbers.** Whoever is no admin sees only their own, with `me.metrics`. Everyone's, a team's, a project's and another person's are for admins and for service keys with `metrics:read`.
- **Only sums.** With `metrics: "groups"` nothing is recorded per person, and everyone, a team or a project of fewer than five people shows nothing, to admins either (`too_few_people`). That does not hide a person from an admin who looks: a day on which only one of a group was at work is that person's, two groups one person apart differ by their numbers, and a team or project that has grown to five also shows what was recorded while it was smaller.

## Operations

### session

#### session.open

`POST /session` — Signs in with the one-time token that `omp-mesh-relay console` printed, and sets the session cookie.

who: anyone.

Body: `token: string`

Returns: `Me`

#### session.close

`DELETE /session` — Signs this browser out.

who: member.

Returns: `{}`

#### session.options

`GET /session` — What the signed-out page needs: whether sign-in with GitHub is on, and for which organization.

who: anyone.

Returns: `{github?: {who: "invited" \| "organization" \| "both", organization?: string}}`

#### session.visit

`POST /session/visit` — How this browser's last visit to GitHub ended, told once; nothing when it made none.

who: anyone.

Returns: `{outcome?: "linked" \| "created" \| "installed" \| "cancelled" \| "expired" \| "not_member" \| "not_invited" \| "invite_ended" \| "pending" \| "suspended" \| "removed" \| "taken" \| "already_linked" \| "not_set_up" \| "not_installed" \| "waiting" \| "unreachable" \| "app_refused" \| "wrong_organization" \| "session_ended" \| "rate_limited", login?: string}`

#### session.github

`POST /session/github` — Starts signing in with GitHub: the browser goes to `url` and comes back to the console page `back`.

who: anyone.

Body: `back?: string`

Returns: `{url: string}`

#### session.passkeyOptions

`POST /session/passkey/options` — Starts confirming with a passkey: what the browser is asked to sign, good once for five minutes.

who: member.

Returns: `{challenge: string, rp_id: string, allow: [{id: string, transports: [string]}], timeout_ms: integer}`

#### session.passkey

`POST /session/passkey` — Confirms with a passkey. The session gets the rights of its person's role, under a new cookie.

who: member.

Body: `credential_id: string`, `client_data: string`, `authenticator_data: string`, `signature: string`, `user_handle?: string`

Returns: `Me`

### me

#### me.passkeys

`GET /me/passkeys` — Your passkeys.

who: member.

Returns: `{items: [{id: uuid, name: string, created_at: integer, used_at?: integer, synced: boolean, rp_id: string, here: boolean}]}`

#### me.passkeyOptions

`POST /me/passkeys/options` — Starts registering a passkey, for owners and admins: after confirming within 15 minutes, or, for the first one, with the code an owner made for you.

who: member.

Body: `code?: string`

Returns: `{challenge: string, rp: {id: string, name: string}, user: {id: string, name: string, display_name: string}, algorithms: [integer], exclude: [{id: string, transports: [string]}], timeout_ms: integer}`

#### me.registerPasskey

`POST /me/passkeys` — Registers the passkey the browser made. The session is confirmed with it, under a new cookie.

who: member.

Body: `name: string`, `code?: string`, `credential_id: string`, `client_data: string`, `attestation_object: string`, `transports: [string]`

Returns: `Me`

#### me.removePasskey

`DELETE /me/passkeys/{passkey}` — Removes a passkey of yours, and ends your other sessions.

who: member; fresh sign-in.

Returns: `{}`

#### me.sessions

`GET /me/sessions` — The browsers you are signed in with.

who: member.

Returns: `{items: [{id: uuid, created_at: integer, seen_at: integer, browser: string, via: "link" \| "github", current: boolean}]}`

#### me.endSession

`DELETE /me/sessions/{session}` — Signs one of your browsers out at once.

who: member.

Returns: `{}`

#### me.endOtherSessions

`DELETE /me/sessions` — Signs out every browser of yours but this one.

who: member.

Returns: `{ended: integer}`

### sessions

#### sessions.endAll

`DELETE /sessions` — Signs out every browser of everybody; yours stays.

who: owner.

Returns: `{ended: integer}`

### invitations

#### invitations.list

`GET /invitations` — GitHub accounts invited that have not signed in yet.

who: admin; key: `people:read`.

Returns: `{items: [Invitation]}`

#### invitations.lookup

`GET /invitations/lookup` — The GitHub account a username names, to confirm before inviting it, and who here already has it.

who: admin; key: `people:read`.

Query: `login: string`

Returns: `{login: string, account: integer, name?: string, person?: PersonRef}`

#### invitations.create

`POST /invitations` — Invites one GitHub account, as a member at most. An account somebody here has signed in with is given the projects and teams at once; `person` links it to somebody added by hand (owners only). Send the answer's `link`, which by itself grants nothing.

who: admin; key: `people:write`; fresh sign-in; `Idempotency-Key`.

Body: `login: string`, `account?: integer`, `projects?: [uuid]`, `teams?: [uuid]`, `ends?: string`, `person?: uuid`

Returns: `{link: string, invitation?: Invitation, person?: Person}`

#### invitations.withdraw

`DELETE /invitations/{invitation}` — Withdraws an invitation nobody has used yet.

who: admin; key: `people:write`.

Returns: `{}`

### me

#### me.linkGithub

`POST /me/github` — Starts linking your GitHub account, so that you can sign in with it: the browser goes to `url`.

who: member; fresh sign-in.

Body: `back?: string`

Returns: `{url: string}`

#### me.get

`GET /me` — Who is signed in, and until when.

who: member.

Returns: `Me`

#### me.access

`GET /me/access` — The projects you are on, and why.

who: member.

Returns: `{items: [{project: Ref, reasons: [Reason]}]}`

#### me.machines

`GET /me/machines` — Your machines. `first`: there never was one, so a code of `me.createCode` lets one in.

who: member.

Returns: `{items: [Machine], first: boolean}`

#### me.removeMachine

`DELETE /me/machines/{machine}` — Removes a machine of yours, and unless `keep_added` also those that joined with a code from it.

who: member.

Query: `keep_added?: boolean`

Returns: `{removed: [Ref], kept: [Ref]}`

#### me.deliveries

`GET /me/deliveries` — Messages to and from your agents, newest first, as `deliveries.list` shows them. Never the text.

who: member.

Query: `state?: "open" \| "failed" \| "pending" \| "offered" \| "held" \| "granted" \| "unsure" \| "recorded" \| "answered" \| "refused" \| "expired" \| "unconfirmed"`, `before?: string`, `limit?: integer`

Returns: `{items: [Delivery], next?: string}`

#### me.releaseDelivery

`POST /me/deliveries/{delivery}/release` — Offers a message that waits for your agents to them again, past the count of replies in a row. A limit on how often messages start work still holds.

who: member.

Returns: `{}`

#### me.cancelDelivery

`DELETE /me/deliveries/{delivery}` — Drops a message to or from your agents that nobody has taken yet. Its sender is told that a person dropped it.

who: member.

Returns: `{}`

#### me.createCode

`POST /me/codes` — Makes a code that joins the first machine you ever had here; it works once, for ten minutes, and is shown once. Later ones take a code from a machine that is in (`/mesh connect`), or from the relay's command line.

who: member; fresh sign-in; `Idempotency-Key`.

Returns: `{id: uuid, code?: string, expires_at: integer}`

#### me.metrics

`GET /me/metrics` — Everything recorded about you: the same numbers an admin sees.

who: member.

Query: `from?: string`, `to?: string`, `days?: integer`, `format?: "json" \| "csv"`, `group_by?: "day" \| "model" \| "tool" \| "agent" \| "project"`

Returns: `MetricsReport`

### people

#### people.list

`GET /people` — Everyone, removed people included.

who: admin; key: `people:read`.

Returns: `{items: [Person]}`

#### people.get

`GET /people/{person}` — One person and their teams.

who: admin; key: `people:read`.

Returns: `PersonDetail`

#### people.create

`POST /people` — Adds a person under a name nobody has had.

who: admin; key: `people:write`; `Idempotency-Key`.

Body: `name: string`

Returns: `Person`

#### people.rename

`PATCH /people/{person}` — Renames a person who has no machine; machines sign their person's name. The old name stays taken.

who: admin; key: `people:write`; on: the person; `If-Match`.

Body: `name: string`

Returns: `Person`

#### people.setRole

`PUT /people/{person}/role` — Makes a person an owner, an admin or a member. The last owner stays one.

who: owner; fresh sign-in when it gives more; `If-Match`.

Body: `role: "member" \| "admin" \| "owner"`

Returns: `Person`

#### people.suspend

`PUT /people/{person}/suspension` — Suspends a person: their browser and machines are out at once and their unread messages are withdrawn.

who: admin; key: `people:write`; on: the person; `If-Match`.

Returns: `Person`

#### people.unsuspend

`DELETE /people/{person}/suspension` — Lifts a suspension; their machines come back by themselves.

who: admin; key: `people:write`; on: the person; fresh sign-in; `If-Match`.

Returns: `Person`

#### people.remove

`DELETE /people/{person}` — Removes a person, their memberships and their machines. Their name is never given to anyone else.

who: admin; key: `people:write`; on: the person; `If-Match`.

Returns: `Person`

#### people.restore

`POST /people/{person}/restore` — Brings a removed person back, with no project and no machine.

who: admin; key: `people:write`; on: the person; fresh sign-in; `If-Match`.

Returns: `Person`

#### people.linkGithub

`PUT /people/{person}/github` — Links a GitHub account to a person who does not do it themselves. `account` is the one confirmed; it is refused if the username names another now.

who: owner; fresh sign-in; `If-Match`.

Body: `login: string`, `account?: integer`

Returns: `Person`

#### people.setInvitationEnd

`PATCH /people/{person}/invitation` — Sets the day an invited person's access by invitation ends, or, without `ends`, that it does not.

who: admin; key: `people:write`; on: the person; fresh sign-in; `If-Match`.

Body: `ends?: string`

Returns: `Person`

#### people.unlinkGithub

`DELETE /people/{person}/github` — Unlinks a person's GitHub account. They are signed out, and no longer compared with the organization.

who: owner; fresh sign-in; `If-Match`.

Returns: `Person`

#### people.passkeys

`GET /people/{person}/passkeys` — A person's passkeys.

who: owner.

Returns: `{items: [{id: uuid, name: string, created_at: integer, used_at?: integer, synced: boolean, rp_id: string, here: boolean}]}`

#### people.createPasskeyCode

`POST /people/{person}/passkey-code` — Makes a code with which an owner or admin without a passkey registers their first one, from their own signed-in browser. Hand it over outside the mesh; it works once, for 15 minutes, and is shown once.

who: owner; fresh sign-in; `Idempotency-Key`.

Returns: `{id: uuid, code?: string, expires_at: integer}`

#### people.removePasskey

`DELETE /people/{person}/passkeys/{passkey}` — Removes a person's passkey and ends their sessions.

who: owner; fresh sign-in.

Returns: `{}`

#### people.access

`GET /people/{person}/access` — The projects a person is on, and why.

who: admin; key: `people:read`.

Returns: `{items: [{project: Ref, reasons: [Reason]}]}`

#### people.machines

`GET /people/{person}/machines` — A person's machines, removed ones included.

who: admin; key: `machines:read`.

Returns: `{items: [Machine]}`

#### people.metrics

`GET /people/{person}/metrics` — One person's numbers.

who: admin; key: `metrics:read`.

Query: `from?: string`, `to?: string`, `days?: integer`, `format?: "json" \| "csv"`, `group_by?: "day" \| "model" \| "tool" \| "agent" \| "project"`

Returns: `MetricsReport`

#### people.deleteMetrics

`DELETE /people/{person}/metrics` — Deletes everything recorded about a person; what stays is in the sums of projects and the relay, without their name.

who: owner.

Returns: `{}`

### teams

#### teams.list

`GET /teams` — Every team.

who: admin; key: `teams:read`.

Returns: `{items: [Team]}`

#### teams.get

`GET /teams/{team}` — One team, its people and its projects.

who: admin; key: `teams:read`.

Returns: `TeamDetail`

#### teams.create

`POST /teams` — Creates an empty team.

who: admin; key: `teams:write`; `Idempotency-Key`.

Body: `name: string`

Returns: `TeamDetail`

#### teams.rename

`PATCH /teams/{team}` — Renames a team.

who: admin; key: `teams:write`; `If-Match`.

Body: `name: string`

Returns: `TeamDetail`

#### teams.metrics

`GET /teams/{team}/metrics` — The numbers of a team's people as one sum.

who: admin; key: `metrics:read`.

Query: `from?: string`, `to?: string`, `days?: integer`, `format?: "json" \| "csv"`, `group_by?: "day" \| "model" \| "tool" \| "agent" \| "project"`

Returns: `MetricsReport`

#### teams.delete

`DELETE /teams/{team}` — Deletes a team; access that only it gave ends.

who: admin; key: `teams:write`; `If-Match`.

Returns: `{}`

#### teams.addMember

`PUT /teams/{team}/members/{person}` — Puts a person on a team.

who: admin; key: `teams:write`; on: the person; fresh sign-in.

Returns: `TeamDetail`

#### teams.removeMember

`DELETE /teams/{team}/members/{person}` — Takes a person off a team. The version is the team's.

who: admin; key: `teams:write`; on: the person; `If-Match`.

Returns: `TeamDetail`

#### teams.addProject

`PUT /teams/{team}/projects/{project}` — Gives a team a project: everyone on the team is on it.

who: admin; key: `teams:write`; fresh sign-in.

Returns: `TeamDetail`

#### teams.removeProject

`DELETE /teams/{team}/projects/{project}` — Takes a project away from a team. The version is the team's.

who: admin; key: `teams:write`; `If-Match`.

Returns: `TeamDetail`

### projects

#### projects.list

`GET /projects` — Members see non-archived public projects and non-archived hidden projects they are on. Owners, admins, and service keys with `projects:read` see all projects.

who: member; key: `projects:read`.

Returns: `{items: [Project]}`

#### projects.get

`GET /projects/{project}` — One project. Returns `404 Not Found` if it does not exist or if a member who is not on it requests a hidden or archived project. Members can look up non-archived public projects without being on them.

who: member; key: `projects:read`.

Returns: `Project`

#### projects.metrics

`GET /projects/{project}/metrics` — The numbers of the work on a project as one sum.

who: admin; key: `metrics:read`.

Query: `from?: string`, `to?: string`, `days?: integer`, `format?: "json" \| "csv"`, `group_by?: "day" \| "model" \| "tool" \| "agent" \| "project"`

Returns: `MetricsReport`

#### projects.access

`GET /projects/{project}/access` — Everyone on a project, and why. For members on it, owners, admins, and service keys with `projects:read`. Like `projects.get`, returns `404 Not Found` for a missing project or one concealed from the member. A member who is not on a listed public project gets `403 Forbidden` here even though they can look it up.

who: member; key: `projects:read`.

Returns: `{items: [{person: PersonRef, reasons: [Reason]}]}`

#### projects.presence

`GET /projects/{project}/presence` — Who of a project is connected now, and on which issue. For those on it, and admins.

who: member; key: `projects:read`.

Returns: `{items: [{person: Ref, conversations: [Conversation]}]}`

#### projects.create

`POST /projects` — Creates a project. Unless `hidden` says otherwise, the relay's setting decides who sees it.

who: admin; key: `projects:write`; `Idempotency-Key`.

Body: `name: string`, `repositories: [string]`, `hidden?: boolean`

Returns: `Project`

#### projects.update

`PATCH /projects/{project}` — Hides or opens a project, archives it or brings it back. Archiving ends everyone's access.

who: admin; key: `projects:write`; fresh sign-in when it gives more; `If-Match`.

Body: `hidden?: boolean`, `archived?: boolean`

Returns: `Project`

#### projects.delete

`DELETE /projects/{project}` — Deletes a project and the messages sent for it.

who: admin; key: `projects:write`; `If-Match`.

Returns: `{}`

#### projects.addRepositories

`POST /projects/{project}/repositories` — Adds repositories to a project.

who: admin; key: `projects:write`.

Body: `repositories: [string]`

Returns: `Project`

#### projects.removeRepository

`DELETE /projects/{project}/repositories` — Takes a repository off a project.

who: admin; key: `projects:write`; `If-Match`.

Query: `repository: string`

Returns: `Project`

#### projects.addPerson

`PUT /projects/{project}/people/{person}` — Puts a person on a project directly.

who: admin; key: `projects:write`; on: the person; fresh sign-in.

Returns: `{}`

#### projects.removePerson

`DELETE /projects/{project}/people/{person}` — Takes away a person's direct membership. `remains` lists what still gives them the project. The version is the project's.

who: admin; key: `projects:write`; on: the person; `If-Match`.

Returns: `{remains: [Reason]}`

### machines

#### machines.list

`GET /machines` — Every machine that was not removed.

who: admin; key: `machines:read`.

Returns: `{items: [Machine]}`

#### machines.get

`GET /machines/{machine}` — One machine.

who: admin; key: `machines:read`.

Returns: `Machine`

#### machines.remove

`DELETE /machines/{machine}` — Removes a machine, and unless `keep_added` also those that joined with a code from it.

who: admin; key: `machines:write`; on: the machine's person.

Query: `keep_added?: boolean`

Returns: `{removed: [Ref], kept: [Ref]}`

### deliveries

#### deliveries.list

`GET /deliveries` — Who wrote to whom, when and what became of it, newest first. Never the text.

who: admin; key: `deliveries:read`.

Query: `state?: "open" \| "failed" \| "pending" \| "offered" \| "held" \| "granted" \| "unsure" \| "recorded" \| "answered" \| "refused" \| "expired" \| "unconfirmed"`, `person?: uuid`, `project?: uuid`, `before?: string`, `limit?: integer`

Returns: `{items: [Delivery], next?: string}`

### keys

#### keys.list

`GET /keys` — Service keys, ended ones included.

who: admin.

Returns: `{items: [ServiceKey]}`

#### keys.create

`POST /keys` — Makes a service key, for 90 days unless `days` says otherwise. The secret is shown once.

who: admin; fresh sign-in; `Idempotency-Key`.

Body: `name: string`, `scopes: ["people:read" \| "people:write" \| "teams:read" \| "teams:write" \| "projects:read" \| "projects:write" \| "machines:read" \| "machines:write" \| "deliveries:read" \| "audit:read" \| "health:read" \| "metrics:read"]`, `days?: integer`

Returns: `{key: ServiceKey, secret?: string}`

#### keys.rotate

`POST /keys/{key}/rotate` — Gives a key a new secret and lifetime, and makes you the one it answers for.

who: admin; on: the key's maker; fresh sign-in.

Returns: `{key: ServiceKey, secret?: string}`

#### keys.revoke

`DELETE /keys/{key}` — Ends a key at once.

who: admin; on: the key's maker.

Returns: `{}`

### audit

#### audit.list

`GET /audit` — What was done, by whom, to whom and whether it was refused, newest first.

who: admin; key: `audit:read`.

Query: `person?: uuid`, `action?: string`, `result?: "ok" \| "refused"`, `from?: integer`, `to?: integer`, `before?: integer`, `limit?: integer`

Returns: `{items: [AuditEntry], next?: integer}`

#### audit.export

`GET /audit/export` — The audit log as one JSON object per line, oldest first.

who: admin; key: `audit:read`.

Query: `from?: integer`, `to?: integer`

Returns: one JSON object per line

### metrics

#### metrics.people

`GET /metrics/people` — Everyone's numbers, one row a person.

who: admin; key: `metrics:read`.

Query: `from?: string`, `to?: string`, `days?: integer`, `format?: "json" \| "csv"`

Returns: `MetricsTable`

#### metrics.teams

`GET /metrics/teams` — The teams' numbers, one row a team.

who: admin; key: `metrics:read`.

Query: `from?: string`, `to?: string`, `days?: integer`, `format?: "json" \| "csv"`

Returns: `MetricsTable`

#### metrics.projects

`GET /metrics/projects` — The projects' numbers, one row a project.

who: admin; key: `metrics:read`.

Query: `from?: string`, `to?: string`, `days?: integer`, `format?: "json" \| "csv"`

Returns: `MetricsTable`

#### metrics.relay

`GET /metrics/relay` — Everyone's numbers as one sum.

who: admin; key: `metrics:read`.

Query: `from?: string`, `to?: string`, `days?: integer`, `format?: "json" \| "csv"`, `group_by?: "day" \| "model" \| "tool" \| "agent" \| "project"`

Returns: `MetricsReport`

### github

#### github.get

`GET /github` — Sign-in with GitHub: whether it is on, and how the last comparison went.

who: owner.

Returns: `{server: string, callbacks: [string], app?: {who: "invited" \| "organization" \| "both", organization?: string, slug: string, url: string, settings_url: string, install_url?: string, installed?: boolean, public?: boolean}, checked_at?: integer, ok_at?: integer, problem?: string, waiting: boolean, held_back: [{person: Ref, role: "member" \| "admin" \| "owner", github?: string}], linked: integer}`

#### github.setup

`POST /github/setup` — Starts registering the app, under `organization` or, for invited accounts only, under your own GitHub account: the browser goes to `url`, a page of the relay that hands the app's description to GitHub.

who: owner; fresh sign-in.

Body: `who: "invited" \| "organization" \| "both"`, `organization?: string`, `back?: string`

Returns: `{url: string}`

#### github.configure

`PUT /github` — Uses an app that exists already. Its secrets are stored beside the database and never shown again.

who: owner; fresh sign-in.

Body: `who: "invited" \| "organization" \| "both"`, `organization?: string`, `client_id: string`, `client_secret: string`, `private_key: string`

Returns: `{server: string, callbacks: [string], app?: {who: "invited" \| "organization" \| "both", organization?: string, slug: string, url: string, settings_url: string, install_url?: string, installed?: boolean, public?: boolean}, checked_at?: integer, ok_at?: integer, problem?: string, waiting: boolean, held_back: [{person: Ref, role: "member" \| "admin" \| "owner", github?: string}], linked: integer}`

#### github.update

`PATCH /github` — Changes who may sign in. Refused while somebody would lose their only way in, or an invitation would be left open.

who: owner; fresh sign-in.

Body: `who: "invited" \| "organization" \| "both"`, `organization?: string`

Returns: `{server: string, callbacks: [string], app?: {who: "invited" \| "organization" \| "both", organization?: string, slug: string, url: string, settings_url: string, install_url?: string, installed?: boolean, public?: boolean}, checked_at?: integer, ok_at?: integer, problem?: string, waiting: boolean, held_back: [{person: Ref, role: "member" \| "admin" \| "owner", github?: string}], linked: integer}`

#### github.check

`POST /github/check` — Compares the organization's members now. `allow` names held-back people who may be suspended.

who: owner.

Body: `allow?: [uuid]`

Returns: `{server: string, callbacks: [string], app?: {who: "invited" \| "organization" \| "both", organization?: string, slug: string, url: string, settings_url: string, install_url?: string, installed?: boolean, public?: boolean}, checked_at?: integer, ok_at?: integer, problem?: string, waiting: boolean, held_back: [{person: Ref, role: "member" \| "admin" \| "owner", github?: string}], linked: integer}`

#### github.disconnect

`DELETE /github` — Turns sign-in with GitHub off and forgets the app's secrets. Linked accounts are kept.

who: owner; fresh sign-in.

Returns: `{server: string, callbacks: [string], app?: {who: "invited" \| "organization" \| "both", organization?: string, slug: string, url: string, settings_url: string, install_url?: string, installed?: boolean, public?: boolean}, checked_at?: integer, ok_at?: integer, problem?: string, waiting: boolean, held_back: [{person: Ref, role: "member" \| "admin" \| "owner", github?: string}], linked: integer}`

### health

#### health.get

`GET /health` — The relay's state.

who: admin; key: `health:read`.

Returns: `Health`

#### health.checkUpdate

`POST /health/check-update` — Checks GitHub Releases now for a newer omp-mesh version.

who: admin.

Returns: `Health`

### settings

#### settings.get

`GET /settings` — The relay's settings.

who: admin.

Returns: `Settings`

#### settings.update

`PATCH /settings` — Changes the relay's settings.

who: owner; `If-Match`.

Body: `new_projects_hidden?: boolean`, `metrics?: "people" \| "groups"`, `time_zone?: string`, `check_updates?: boolean`

Returns: `Settings`

### backups

#### backups.list

`GET /backups` — The backups made through the API, newest first.

who: owner.

Returns: `{items: [Backup]}`

#### backups.create

`POST /backups` — Writes a backup on the relay's machine, without message text or sessions. It cannot be downloaded.

who: owner.

Returns: `Backup`

## Types

- **Ref** `{id: uuid, name: string}`
- **Reason** `{via: "direct" \| "team", team?: Ref, by?: string, at?: integer}`
- **GithubAccount** `{login: string, account: integer, linked_at: integer, organization?: boolean, invitation?: {ends?: string, by?: string, at?: integer}}`
- **Invitation** `{id: uuid, login: string, account: integer, projects: [Ref], teams: [Ref], ends?: string, by: string, at: integer}`
- **Person** `{id: uuid, name: string, role: "member" \| "admin" \| "owner", state: "active" \| "suspended" \| "removed", version: integer, created_at: integer, machine_count: integer, online: boolean, suspended_for: ["admin" \| "not_in_org" \| "invite_ended"], github?: GithubAccount}`
- **PersonRef** `{id: uuid, name: string, role: "member" \| "admin" \| "owner", state: "active" \| "suspended" \| "removed", github?: string}`
- **PersonDetail** `{id: uuid, name: string, role: "member" \| "admin" \| "owner", state: "active" \| "suspended" \| "removed", version: integer, created_at: integer, machine_count: integer, online: boolean, suspended_for: ["admin" \| "not_in_org" \| "invite_ended"], github?: GithubAccount, teams: [Ref]}`
- **Conversation** `{address: string, state: "idle" \| "busy" \| "away", issue?: {repo: string, number: integer}}`
- **Machine** `{id: uuid, name: string, person: Ref, vouched: boolean, created_at: integer, removed_at?: integer, removed_why?: "removed" \| "code_reused" \| "left", conversations: [Conversation], last_seen_at?: integer}`
- **Team** `{id: uuid, name: string, version: integer, created_at: integer, member_count: integer, project_count: integer}`
- **TeamDetail** `{id: uuid, name: string, version: integer, created_at: integer, members: [{id: uuid, name: string, role: "member" \| "admin" \| "owner", state: "active" \| "suspended" \| "removed", github?: string, by?: string, at?: integer}], projects: [{id: uuid, name: string, hidden: boolean, by?: string, at?: integer}]}`
- **Project** `{id: uuid, name: string, repositories: [string], hidden: boolean, archived: boolean, version: integer, created_at: integer, mine: boolean, people_count?: integer, teams?: [Ref]}`
- **Delivery** `{id: uuid, sender: {person: Ref, address: string}, to: string, recipient?: Ref, project: Ref, kind: "message" \| "progress", state: "pending" \| "offered" \| "held" \| "granted" \| "unsure" \| "recorded" \| "answered" \| "refused" \| "expired" \| "unconfirmed", why?: string, waiting?: {rule: "rate" \| "replies" \| "other", since: integer, for: string}, sent_at: integer, size_kib: 1 \| 4 \| 16 \| 32}`
- **ServiceKey** `{id: uuid, name: string, scopes: ["people:read" \| "people:write" \| "teams:read" \| "teams:write" \| "projects:read" \| "projects:write" \| "machines:read" \| "machines:write" \| "deliveries:read" \| "audit:read" \| "health:read" \| "metrics:read"], maker: Ref, created_at: integer, expires_at: integer, last_used_at?: integer, revoked_at?: integer}`
- **AuditEntry** `{id: integer, at: integer, actor: string, actor_kind: "person" \| "key" \| "machine" \| "relay" \| "cli" \| "stranger" \| "unknown", actor_person?: uuid, action: string, target: string, address?: string, result: "ok" \| "refused"}`
- **Health** `{version: string, revision?: string, now: integer, started_at: integer, public_url?: string, connected: {people: integer, machines: integer, conversations: integer}, people: {active: integer, suspended: integer, removed: integer}, teams: integer, projects: integer, machines: {active: integer, unvouched: integer}, deliveries: {open: integer, held: integer, failed_24h: integer, oldest_open_s?: integer}, database_bytes: integer, backup?: {name: string, at: integer}, github?: {who: "invited" \| "organization" \| "both", organization?: string, ok_at?: integer, problem?: string, waiting: boolean}, ending: [{person: Ref, github?: string, ends: string}], proxy?: {refused: integer, at: integer, problem: string}, passkeys: {required: boolean, origin?: string, elsewhere: integer, without: [Ref]}, update: {enabled: boolean, forced_off?: boolean, install: "writable" \| "readonly" \| "container" \| "source", target?: string, latest?: string, published_at?: integer, available: boolean, checked_at?: integer, problem?: string}}`
- **Settings** `{new_projects_hidden: boolean, metrics: "people" \| "groups", time_zone: string, check_updates: boolean, check_updates_locked?: boolean, version: integer, public_url?: string}`
- **Numbers** `{open_s: integer, conversations: integer, prompts: integer, runs: integer, run_s: integer, started_by_message: integer, joined_by_message: integer, secrets: integer, gated: integer, sent: integer, received: integer, got_reply: integer, expired: integer, refused: integer, held: integer, limits: integer, same_issue: integer, tool_calls: integer, subagents: integer, calls: integer, input_tokens: integer, output_tokens: integer, cache_read_tokens: integer, cache_write_tokens: integer, cost_microusd: integer, unpriced_calls: integer}`
- **MetricsDay** `{date: string, first_at?: integer, last_at?: integer, open_s: integer, conversations: integer, prompts: integer, runs: integer, run_s: integer, started_by_message: integer, joined_by_message: integer, secrets: integer, gated: integer, sent: integer, received: integer, got_reply: integer, expired: integer, refused: integer, held: integer, limits: integer, same_issue: integer, tool_calls: integer, subagents: integer, calls: integer, input_tokens: integer, output_tokens: integer, cache_read_tokens: integer, cache_write_tokens: integer, cost_microusd: integer, unpriced_calls: integer}`
- **ModelNumbers** `{model: string, caused: boolean, calls: integer, input_tokens: integer, output_tokens: integer, cache_read_tokens: integer, cache_write_tokens: integer, cost_microusd: integer, unpriced_calls: integer}`
- **ModelDay** `{date: string, model: string, calls: integer, tokens: integer, cost_microusd: integer}`
- **KindCount** `{kind: string, n: integer}`
- **ProjectNumbers** `{id?: uuid, name: string, open_s: integer, conversations: integer, prompts: integer, runs: integer, run_s: integer, started_by_message: integer, joined_by_message: integer, secrets: integer, gated: integer, sent: integer, received: integer, got_reply: integer, expired: integer, refused: integer, held: integer, limits: integer, same_issue: integer, tool_calls: integer, subagents: integer, calls: integer, input_tokens: integer, output_tokens: integer, cache_read_tokens: integer, cache_write_tokens: integer, cost_microusd: integer, unpriced_calls: integer}`
- **ReplyBucket** `{upto_s?: integer, auto: integer, other: integer}`
- **Exchanged** `{id?: uuid, name: string, to_them: integer, from_them: integer}`
- **MachineNumbers** `{id: uuid, name: string, omp?: string, plugin?: string, system?: string, last_day: string}`
- **MetricsReport** `{of: {kind: "person" \| "team" \| "project" \| "relay", id?: uuid, name: string}, from: string, to: string, previous: {from: string, to: string}, time_zone: string, collecting: "people" \| "groups", totals: Numbers, before: Numbers, active_days: integer, days: [MetricsDay], models: [ModelNumbers], model_days: [ModelDay], tools: [KindCount], agents: [KindCount], projects: [ProjectNumbers], replies: [ReplyBucket], auto_reply_median_s?: integer, reply_median_s?: integer, exchanged: [Exchanged], machines: [MachineNumbers]}`
- **MetricsRow** `{id?: uuid, name: string, totals: Numbers, before: Numbers, active_days: integer, last_at?: integer}`
- **MetricsTable** `{from: string, to: string, previous: {from: string, to: string}, time_zone: string, collecting: "people" \| "groups", rows: [MetricsRow]}`
- **Backup** `{name: string, at: integer, bytes: integer}`
- **Me** `{id: uuid, name: string, role: "member" \| "admin" \| "owner", version: integer, signed_in_at: integer, expires_at: integer, fresh_until: integer, rights: "member" \| "admin" \| "owner", github?: GithubAccount, passkeys: {required: boolean, confirmed: boolean, registered: integer, origin?: string}}`

## Errors

RFC 9457 `application/problem+json` with `type`, `title`, `status`, `code` and `detail`, which says what happened and what to do.

| `code` | Status | Meaning |
|---|---|---|
| `bad_request` | 400 | The request is not valid |
| `unauthorized` | 401 | Sign in first |
| `forbidden` | 403 | You may not do this |
| `wrong_origin` | 403 | The request came from another site |
| `fresh_sign_in` | 403 | Sign in again to do this |
| `passkey_required` | 403 | Confirm with your passkey |
| `passkey_refused` | 403 | The passkey was not accepted |
| `other_person` | 409 | Somebody else is signed in here now |
| `not_found` | 404 | Not found |
| `id_conflict` | 409 | This id was used for something else |
| `name_taken` | 409 | That name is taken |
| `conflict` | 409 | This cannot be done as things are |
| `last_owner` | 409 | The last owner stays |
| `too_few_people` | 409 | Too few people to show their numbers |
| `version_mismatch` | 412 | Somebody else changed this first |
| `too_large` | 413 | The request is too large |
| `version_required` | 428 | Say which version you saw |
| `rate_limited` | 429 | Too many requests |
| `internal` | 500 | The relay failed |
