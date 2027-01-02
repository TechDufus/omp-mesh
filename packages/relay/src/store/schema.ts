/** Each entry runs once, in order; `PRAGMA user_version` is the number that have run. Never edit one that has shipped. */
export const MIGRATIONS: readonly string[] = [
	`
CREATE TABLE meta(
	id INTEGER PRIMARY KEY CHECK(id = 1),
	epoch TEXT NOT NULL,
	restored INTEGER NOT NULL,
	clock INTEGER NOT NULL,
	catalog_version INTEGER NOT NULL
) STRICT;

CREATE TABLE members(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, removed_at INTEGER) STRICT;

CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, hidden INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE project_remotes(project_id TEXT NOT NULL REFERENCES projects ON DELETE CASCADE, repo TEXT NOT NULL, PRIMARY KEY(project_id, repo)) STRICT;
CREATE TABLE project_members(
	project_id TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
	member_id TEXT NOT NULL REFERENCES members,
	PRIMARY KEY(project_id, member_id)
) STRICT;

CREATE TABLE devices(
	id TEXT PRIMARY KEY,
	member_id TEXT NOT NULL REFERENCES members,
	name TEXT NOT NULL,
	key TEXT NOT NULL UNIQUE,
	next_handle INTEGER NOT NULL,
	vouch_code TEXT,
	vouch_mac TEXT,
	-- The device whose code this one joined with; null when the code came from the command line.
	added_by TEXT REFERENCES devices,
	created_at INTEGER NOT NULL,
	revoked_at INTEGER
) STRICT;
CREATE UNIQUE INDEX devices_active_name ON devices(member_id, name) WHERE revoked_at IS NULL;

CREATE TABLE device_certs(
	device_id TEXT NOT NULL REFERENCES devices,
	by_key TEXT NOT NULL,
	sig TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY(device_id, by_key)
) STRICT;

CREATE TABLE enroll_codes(
	id TEXT PRIMARY KEY,
	member_id TEXT NOT NULL REFERENCES members,
	secret_hash TEXT NOT NULL,
	made_by TEXT REFERENCES devices,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	failures INTEGER NOT NULL,
	device_id TEXT REFERENCES devices
) STRICT;

-- Rows are never deleted, so a handle is never given out twice.
CREATE TABLE agents(
	id TEXT PRIMARY KEY,
	device_id TEXT NOT NULL REFERENCES devices,
	member_id TEXT NOT NULL REFERENCES members,
	agent_key TEXT NOT NULL,
	handle TEXT NOT NULL,
	instance TEXT NOT NULL,
	online INTEGER NOT NULL,
	-- From this time on the conversation counts as offline; null while it is connected.
	offline_at INTEGER,
	opened_at INTEGER NOT NULL,
	retired_at INTEGER,
	last_seen_at INTEGER NOT NULL,
	UNIQUE(device_id, agent_key),
	UNIQUE(member_id, handle)
) STRICT;

CREATE TABLE envelopes(
	id TEXT PRIMARY KEY,
	from_member TEXT NOT NULL REFERENCES members,
	from_agent TEXT NOT NULL REFERENCES agents,
	from_device TEXT NOT NULL REFERENCES devices,
	from_address TEXT NOT NULL,
	from_project TEXT NOT NULL,
	on_project INTEGER NOT NULL,
	issue TEXT,
	kind TEXT NOT NULL,
	to_text TEXT NOT NULL,
	project TEXT NOT NULL,
	reply_to TEXT,
	hops INTEGER NOT NULL,
	sent_at INTEGER NOT NULL,
	sig TEXT NOT NULL,
	fingerprint TEXT NOT NULL,
	accepted_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	answered_at INTEGER,
	-- Last, so that reading any other column never walks the pages a large body spills into.
	body TEXT NOT NULL
) STRICT;
CREATE INDEX envelopes_sender ON envelopes(from_agent, accepted_at);
CREATE INDEX envelopes_age ON envelopes(accepted_at);

CREATE TABLE deliveries(
	envelope_id TEXT PRIMARY KEY REFERENCES envelopes ON DELETE CASCADE,
	-- The sender and the body's size, repeated here so that routing and the caps never read an envelope.
	from_member TEXT NOT NULL REFERENCES members,
	from_agent TEXT NOT NULL REFERENCES agents,
	bytes INTEGER NOT NULL,
	-- Null only for an anyone question nobody has been chosen for.
	to_member TEXT REFERENCES members,
	anyone INTEGER NOT NULL,
	project_id TEXT NOT NULL REFERENCES projects,
	want_agent TEXT REFERENCES agents,
	agent_id TEXT REFERENCES agents,
	device_id TEXT REFERENCES devices,
	instance TEXT,
	attempt INTEGER NOT NULL DEFAULT 0,
	state TEXT NOT NULL CHECK(state IN('pending','offered','held','granted','unsure','recorded','answered','refused','expired','unconfirmed')),
	was_held INTEGER NOT NULL DEFAULT 0,
	reason TEXT,
	-- Kept after a release: the run it allowed still counts.
	run_at INTEGER,
	-- Offered: take by. Granted: settle by. Pending: not to passed_agent before.
	deadline INTEGER,
	passed_agent TEXT,
	expires_at INTEGER NOT NULL,
	CHECK(state NOT IN('offered','granted','unsure') OR (to_member IS NOT NULL AND agent_id IS NOT NULL AND device_id IS NOT NULL AND instance IS NOT NULL))
) STRICT;
CREATE INDEX deliveries_state ON deliveries(state, to_member);
CREATE INDEX deliveries_sender ON deliveries(from_member, state, bytes);
CREATE INDEX deliveries_runs ON deliveries(to_member, run_at) WHERE run_at IS NOT NULL;
CREATE INDEX deliveries_anyone ON deliveries(to_member) WHERE anyone = 1;

CREATE TABLE audit(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, subject TEXT NOT NULL) STRICT;
`,
	`
-- Why a device was removed, which it is told: 'removed', 'code_reused' or 'left'.
ALTER TABLE devices ADD COLUMN revoked_why TEXT;
-- A side turn answered it; the text has not necessarily entered a conversation.
ALTER TABLE deliveries ADD COLUMN side_answered INTEGER NOT NULL DEFAULT 0;
-- A join secret is too long to guess, so wrong ones are limited by address and never use a code up.
ALTER TABLE enroll_codes DROP COLUMN failures;
`,
	`
-- A catalog is versioned by what its reader can see, so that a change to a hidden project shows nobody else anything.
ALTER TABLE members ADD COLUMN catalog_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE members ADD COLUMN catalog_hash TEXT;
ALTER TABLE meta DROP COLUMN catalog_version;
-- 0 until another device of the person vouched for this one, or none other was left.
ALTER TABLE devices ADD COLUMN vouched INTEGER NOT NULL DEFAULT 1;
`,
	`
-- People: roles, suspension by an admin (the organization's reason will be its own column), and a version for If-Match.
ALTER TABLE members ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK(role IN('owner','admin','member'));
ALTER TABLE members ADD COLUMN suspended_at INTEGER;
ALTER TABLE members ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
-- Names a person was called before; like a current one, never given out again.
CREATE TABLE former_names(name TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members) STRICT;

ALTER TABLE projects ADD COLUMN archived_at INTEGER;
ALTER TABLE projects ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
-- Who added a membership and when; null for what was there before.
ALTER TABLE project_members ADD COLUMN added_by TEXT;
ALTER TABLE project_members ADD COLUMN added_at INTEGER;
CREATE INDEX project_members_member ON project_members(member_id);

CREATE TABLE teams(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, version INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE team_members(
	team_id TEXT NOT NULL REFERENCES teams ON DELETE CASCADE,
	member_id TEXT NOT NULL REFERENCES members,
	added_by TEXT NOT NULL,
	added_at INTEGER NOT NULL,
	PRIMARY KEY(team_id, member_id)
) STRICT;
CREATE INDEX team_members_member ON team_members(member_id);
CREATE TABLE team_projects(
	team_id TEXT NOT NULL REFERENCES teams ON DELETE CASCADE,
	project_id TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
	added_by TEXT NOT NULL,
	added_at INTEGER NOT NULL,
	PRIMARY KEY(team_id, project_id)
) STRICT;
CREATE INDEX team_projects_project ON team_projects(project_id);

-- Who is on which project: their own membership and their teams', of people and projects that are in use.
CREATE VIEW access(project_id, member_id) AS
	SELECT x.project_id, x.member_id FROM project_members x
		JOIN members m ON m.id = x.member_id AND m.removed_at IS NULL AND m.suspended_at IS NULL
		JOIN projects p ON p.id = x.project_id AND p.archived_at IS NULL
	UNION
	SELECT x.project_id, y.member_id FROM team_projects x
		JOIN team_members y ON y.team_id = x.team_id
		JOIN members m ON m.id = y.member_id AND m.removed_at IS NULL AND m.suspended_at IS NULL
		JOIN projects p ON p.id = x.project_id AND p.archived_at IS NULL;

CREATE TABLE sessions(hash TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members, created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL) STRICT;
-- The one-time links the relay's command line prints.
CREATE TABLE owner_links(hash TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE service_keys(
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	hash TEXT NOT NULL UNIQUE,
	scopes TEXT NOT NULL,
	maker TEXT NOT NULL REFERENCES members,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	last_used_at INTEGER,
	revoked_at INTEGER
) STRICT;
-- What each Idempotency-Key was used for, so that a repeat is told from another thing under the same id.
CREATE TABLE creations(id TEXT PRIMARY KEY, input_hash TEXT NOT NULL, at INTEGER NOT NULL) STRICT;

CREATE TABLE settings(id INTEGER PRIMARY KEY CHECK(id = 1), new_projects_hidden INTEGER NOT NULL, version INTEGER NOT NULL) STRICT;
INSERT INTO settings(id, new_projects_hidden, version) VALUES(1, 1, 1);

-- 1 for a code a browser session made: see the device it lets in.
ALTER TABLE enroll_codes ADD COLUMN via_session INTEGER NOT NULL DEFAULT 0;
-- 1 when only a certificate makes it count as the person's own, never that no other machine is left.
ALTER TABLE devices ADD COLUMN strict INTEGER NOT NULL DEFAULT 0;

ALTER TABLE audit ADD COLUMN result TEXT NOT NULL DEFAULT 'ok';
ALTER TABLE audit ADD COLUMN address TEXT;
-- The person it was done to.
ALTER TABLE audit ADD COLUMN person TEXT;

CREATE INDEX envelopes_text ON envelopes(expires_at) WHERE body <> '';
`,
	`
-- Numbers (docs/console.md, Metrics). The zone is chosen on the first start and names the day of every number.
ALTER TABLE settings ADD COLUMN metrics TEXT NOT NULL DEFAULT 'people' CHECK(metrics IN('people','groups'));
ALTER TABLE settings ADD COLUMN time_zone TEXT;
-- The last day whose rows were added into its month.
ALTER TABLE meta ADD COLUMN rolled INTEGER NOT NULL DEFAULT 0;
-- After a switch to only groups: the next and the last day whose rows per person still wait to go into the sums.
ALTER TABLE meta ADD COLUMN folding INTEGER;
ALTER TABLE meta ADD COLUMN folding_to INTEGER;
-- 1 once a conversation has been counted; those from before are not new ones.
ALTER TABLE agents ADD COLUMN counted INTEGER NOT NULL DEFAULT 0;
UPDATE agents SET counted = 1;
-- What of a delivery has been counted once: 1 held, 2 received.
ALTER TABLE deliveries ADD COLUMN metered INTEGER NOT NULL DEFAULT 0;

-- Small ids for who and what. No key refers to people or projects, so that deleting one keeps the sums.
CREATE TABLE metric_ids(
	id INTEGER PRIMARY KEY,
	kind TEXT NOT NULL CHECK(kind IN('person','team','project','device','model')),
	ref TEXT NOT NULL,
	name TEXT NOT NULL,
	UNIQUE(kind, ref)
) STRICT;
-- A deleted project's numbers keep the name it had last.
CREATE TRIGGER metric_project_renamed AFTER UPDATE OF name ON projects BEGIN
	UPDATE metric_ids SET name = NEW.name WHERE kind = 'project' AND ref = NEW.id;
END;

-- In all of these: day is days since 1970 in the relay's zone, and after 13 months the first of its month. who is a
-- person, 0 for nobody, or a team, negated, when only groups are recorded. project 0 is none. Exactly one row of a
-- thing has prim = 1, so that sums over prim = 1 count it once and sums over one project count it in each.
CREATE TABLE activity_days(
	day INTEGER NOT NULL, who INTEGER NOT NULL, project INTEGER NOT NULL, prim INTEGER NOT NULL,
	open_s INTEGER NOT NULL, conversations INTEGER NOT NULL, prompts INTEGER NOT NULL, runs INTEGER NOT NULL, run_s INTEGER NOT NULL,
	started_by_message INTEGER NOT NULL, joined_by_message INTEGER NOT NULL, secrets INTEGER NOT NULL, gated INTEGER NOT NULL,
	sent INTEGER NOT NULL, received INTEGER NOT NULL, got_reply INTEGER NOT NULL, expired INTEGER NOT NULL, refused INTEGER NOT NULL,
	held INTEGER NOT NULL, limits INTEGER NOT NULL, same_issue INTEGER NOT NULL,
	tool_read INTEGER NOT NULL, tool_search INTEGER NOT NULL, tool_edit INTEGER NOT NULL, tool_shell INTEGER NOT NULL, tool_eval INTEGER NOT NULL,
	tool_task INTEGER NOT NULL, tool_web INTEGER NOT NULL, tool_code INTEGER NOT NULL, tool_forge INTEGER NOT NULL, tool_session INTEGER NOT NULL,
	tool_memory INTEGER NOT NULL, tool_mcp INTEGER NOT NULL, tool_other INTEGER NOT NULL,
	agent_task INTEGER NOT NULL, agent_sonic INTEGER NOT NULL, agent_scout INTEGER NOT NULL, agent_reviewer INTEGER NOT NULL,
	agent_security_reviewer INTEGER NOT NULL, agent_other INTEGER NOT NULL,
	first_at INTEGER, last_at INTEGER,
	PRIMARY KEY(day, who, project, prim)
) STRICT, WITHOUT ROWID;
CREATE TABLE usage_days(
	day INTEGER NOT NULL, who INTEGER NOT NULL, project INTEGER NOT NULL, prim INTEGER NOT NULL, model INTEGER NOT NULL, caused INTEGER NOT NULL,
	calls INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
	cost_microusd INTEGER NOT NULL, unpriced INTEGER NOT NULL,
	PRIMARY KEY(day, who, project, prim, model, caused)
) STRICT, WITHOUT ROWID;
-- How long replies took, in fixed steps: the one who replied.
CREATE TABLE reply_days(
	day INTEGER NOT NULL, who INTEGER NOT NULL, project INTEGER NOT NULL, auto INTEGER NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL,
	PRIMARY KEY(day, who, project, auto, bucket)
) STRICT, WITHOUT ROWID;
CREATE TABLE exchange_days(
	day INTEGER NOT NULL, sender INTEGER NOT NULL, recipient INTEGER NOT NULL, project INTEGER NOT NULL, n INTEGER NOT NULL,
	PRIMARY KEY(day, sender, recipient, project)
) STRICT, WITHOUT ROWID;
CREATE TABLE machine_days(
	day INTEGER NOT NULL, who INTEGER NOT NULL, device INTEGER NOT NULL, omp TEXT, plugin TEXT, system TEXT,
	PRIMARY KEY(day, who, device)
) STRICT, WITHOUT ROWID;
-- The last batch counted of each omp process, and which machine that process is on.
CREATE TABLE usage_batches(instance TEXT PRIMARY KEY, device_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
`,
	`
-- Sign-in with GitHub. A person is found by the account's numeric id on one server, and by nothing else.
CREATE TABLE identities(
	server TEXT NOT NULL,
	subject INTEGER NOT NULL,
	member_id TEXT NOT NULL UNIQUE REFERENCES members,
	login TEXT NOT NULL,
	linked_at INTEGER NOT NULL,
	verified_at INTEGER NOT NULL,
	-- Why the account lets them in. The organization: null when it never did, 0 once they left it.
	org_member INTEGER,
	-- An invitation: invited_at is null when there was none, ends_day when it has no end.
	invited_by TEXT,
	invited_at INTEGER,
	ends_day INTEGER,
	PRIMARY KEY(server, subject)
) STRICT;
-- Accounts invited that have not signed in yet; projects and teams are JSON lists of ids.
CREATE TABLE invitations(
	id TEXT PRIMARY KEY,
	server TEXT NOT NULL,
	subject INTEGER NOT NULL,
	login TEXT NOT NULL,
	projects TEXT NOT NULL,
	teams TEXT NOT NULL,
	ends_day INTEGER,
	invited_by TEXT NOT NULL,
	invited_at INTEGER NOT NULL,
	UNIQUE(server, subject)
) STRICT;
-- Sessions can be listed and ended one by one, and say how and from what kind of browser they were made. Those made
-- before are ended.
DELETE FROM sessions;
ALTER TABLE sessions ADD COLUMN id TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN via TEXT NOT NULL DEFAULT 'link' CHECK(via IN('link','github'));
ALTER TABLE sessions ADD COLUMN browser TEXT NOT NULL DEFAULT '';
-- Suspended because no reason to be here holds any more; independent of suspension by an admin.
ALTER TABLE members ADD COLUMN lapsed_at INTEGER;
DROP VIEW access;
CREATE VIEW access(project_id, member_id) AS
	SELECT x.project_id, x.member_id FROM project_members x
		JOIN members m ON m.id = x.member_id AND m.removed_at IS NULL AND m.suspended_at IS NULL AND m.lapsed_at IS NULL
		JOIN projects p ON p.id = x.project_id AND p.archived_at IS NULL
	UNION
	SELECT x.project_id, y.member_id FROM team_projects x
		JOIN team_members y ON y.team_id = x.team_id
		JOIN members m ON m.id = y.member_id AND m.removed_at IS NULL AND m.suspended_at IS NULL AND m.lapsed_at IS NULL
		JOIN projects p ON p.id = x.project_id AND p.archived_at IS NULL;
-- How comparing with the organization last went; a row only while the organization is one of the ways in.
CREATE TABLE github_check(
	id INTEGER PRIMARY KEY CHECK(id = 1),
	checked_at INTEGER,
	ok_at INTEGER,
	problem TEXT,
	-- JSON list of member ids that are not members any more and were not suspended without a word.
	held_back TEXT NOT NULL DEFAULT '[]',
	-- The app was last seen installed.
	installed INTEGER NOT NULL DEFAULT 0,
	-- Restored from a backup and not compared since: nobody comes in through GitHub yet.
	restored INTEGER NOT NULL DEFAULT 0,
	-- Invited accounts are a way in too, so whoever is invited does not wait for GitHub.
	invites INTEGER NOT NULL DEFAULT 0
) STRICT;
`,
	`
-- A version rises with everything a confirmation can rest on, however it was changed, so that If-Match fails when the
-- facts moved. A person's: what they are on, their linked account, their machines. A project's: who is on it and its
-- repositories. A team's: its people and projects, and anything about one of those projects.
CREATE TRIGGER version_project_member_added AFTER INSERT ON project_members BEGIN
	UPDATE members SET version = version + 1 WHERE id = new.member_id;
	UPDATE projects SET version = version + 1 WHERE id = new.project_id;
END;
CREATE TRIGGER version_project_member_removed AFTER DELETE ON project_members BEGIN
	UPDATE members SET version = version + 1 WHERE id = old.member_id;
	UPDATE projects SET version = version + 1 WHERE id = old.project_id;
END;
CREATE TRIGGER version_team_member_added AFTER INSERT ON team_members BEGIN
	UPDATE members SET version = version + 1 WHERE id = new.member_id;
	UPDATE teams SET version = version + 1 WHERE id = new.team_id;
	UPDATE projects SET version = version + 1 WHERE id IN (SELECT project_id FROM team_projects WHERE team_id = new.team_id);
END;
CREATE TRIGGER version_team_member_removed AFTER DELETE ON team_members BEGIN
	UPDATE members SET version = version + 1 WHERE id = old.member_id;
	UPDATE teams SET version = version + 1 WHERE id = old.team_id;
	UPDATE projects SET version = version + 1 WHERE id IN (SELECT project_id FROM team_projects WHERE team_id = old.team_id);
END;
CREATE TRIGGER version_team_project_added AFTER INSERT ON team_projects BEGIN
	UPDATE teams SET version = version + 1 WHERE id = new.team_id;
	UPDATE projects SET version = version + 1 WHERE id = new.project_id;
	UPDATE members SET version = version + 1 WHERE id IN (SELECT member_id FROM team_members WHERE team_id = new.team_id);
END;
CREATE TRIGGER version_team_project_removed AFTER DELETE ON team_projects BEGIN
	UPDATE teams SET version = version + 1 WHERE id = old.team_id;
	UPDATE projects SET version = version + 1 WHERE id = old.project_id;
	UPDATE members SET version = version + 1 WHERE id IN (SELECT member_id FROM team_members WHERE team_id = old.team_id);
END;
CREATE TRIGGER version_repository_added AFTER INSERT ON project_remotes BEGIN
	UPDATE projects SET version = version + 1 WHERE id = new.project_id;
END;
CREATE TRIGGER version_repository_removed AFTER DELETE ON project_remotes BEGIN
	UPDATE projects SET version = version + 1 WHERE id = old.project_id;
END;
CREATE TRIGGER version_project_changed AFTER UPDATE OF version ON projects BEGIN
	UPDATE teams SET version = version + 1 WHERE id IN (SELECT team_id FROM team_projects WHERE project_id = new.id);
END;
CREATE TRIGGER version_project_archived AFTER UPDATE OF archived_at ON projects BEGIN
	UPDATE members SET version = version + 1 WHERE id IN (
		SELECT member_id FROM project_members WHERE project_id = new.id
		UNION SELECT y.member_id FROM team_projects x JOIN team_members y ON y.team_id = x.team_id WHERE x.project_id = new.id);
END;
CREATE TRIGGER version_account_linked AFTER INSERT ON identities BEGIN
	UPDATE members SET version = version + 1 WHERE id = new.member_id;
END;
CREATE TRIGGER version_account_unlinked AFTER DELETE ON identities BEGIN
	UPDATE members SET version = version + 1 WHERE id = old.member_id;
END;
-- Not for the hourly note of when GitHub was last asked.
CREATE TRIGGER version_account_changed AFTER UPDATE ON identities
WHEN old.login IS NOT new.login OR old.org_member IS NOT new.org_member OR old.invited_at IS NOT new.invited_at OR old.ends_day IS NOT new.ends_day BEGIN
	UPDATE members SET version = version + 1 WHERE id = new.member_id;
END;
CREATE TRIGGER version_machine_added AFTER INSERT ON devices BEGIN
	UPDATE members SET version = version + 1 WHERE id = new.member_id;
END;
CREATE TRIGGER version_machine_removed AFTER UPDATE OF revoked_at ON devices BEGIN
	UPDATE members SET version = version + 1 WHERE id = new.member_id;
END;

-- What kind of thing an actor is, and the person behind it, so that no name can pass for the relay or a stranger.
-- Entries from before say 'unknown' where their actor is nothing this relay still knows.
ALTER TABLE audit ADD COLUMN actor_kind TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE audit ADD COLUMN actor_person TEXT;
UPDATE audit SET
	actor_kind = CASE
		WHEN actor IN ('cli', 'relay', 'stranger') THEN actor
		WHEN EXISTS(SELECT 1 FROM members WHERE id = audit.actor) THEN 'person'
		WHEN EXISTS(SELECT 1 FROM service_keys WHERE id = audit.actor) THEN 'key'
		WHEN EXISTS(SELECT 1 FROM devices WHERE id = audit.actor) THEN 'machine'
		ELSE 'unknown' END,
	actor_person = coalesce(
		(SELECT id FROM members WHERE id = audit.actor),
		(SELECT maker FROM service_keys WHERE id = audit.actor),
		(SELECT member_id FROM devices WHERE id = audit.actor));
`,
	`
-- Passkeys: the second thing an owner or admin proves. Public keys only; a session says when it last was confirmed.
ALTER TABLE sessions ADD COLUMN passkey_at INTEGER;
CREATE TABLE passkeys(
	id TEXT PRIMARY KEY,
	member_id TEXT NOT NULL REFERENCES members,
	-- The name of the address it was made for; it works at no other.
	rp_id TEXT NOT NULL,
	credential_id TEXT NOT NULL UNIQUE,
	alg INTEGER NOT NULL,
	-- A JSON Web Key.
	public_key TEXT NOT NULL,
	sign_count INTEGER NOT NULL,
	backup_eligible INTEGER NOT NULL,
	-- JSON list of what the browser said it can be reached over.
	transports TEXT NOT NULL,
	name TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	used_at INTEGER
) STRICT;
CREATE INDEX passkeys_person ON passkeys(member_id);
-- The one code open for a person who has no passkey yet; its hash only.
CREATE TABLE passkey_codes(
	member_id TEXT PRIMARY KEY REFERENCES members,
	id TEXT NOT NULL UNIQUE,
	hash TEXT NOT NULL,
	made_by TEXT NOT NULL,
	expires_at INTEGER NOT NULL
) STRICT;
`,
	`
-- Since when a message has waited at the relay, whether its person let it in past the count of replies, and whether
-- a plugin has turned it down for a rate since.
ALTER TABLE deliveries ADD COLUMN held_at INTEGER;
ALTER TABLE deliveries ADD COLUMN released INTEGER NOT NULL DEFAULT 0;
ALTER TABLE deliveries ADD COLUMN turned_down INTEGER NOT NULL DEFAULT 0;
`,
	`
-- A device signs one public mail key for its lifetime. An older device has neither field.
ALTER TABLE devices ADD COLUMN mail_key TEXT;
ALTER TABLE devices ADD COLUMN mail_sig TEXT;
ALTER TABLE members ADD COLUMN mail_revision INTEGER NOT NULL DEFAULT 1;
-- The signed envelope's recipient device ids only, so routing never loads ciphertext.
ALTER TABLE deliveries ADD COLUMN mail_to TEXT;
`,
	`
-- A display hint from the linked account, never a member name or a sign-in key.
ALTER TABLE identities ADD COLUMN display_name TEXT;
`,
	`
-- Automatic daily check for newer omp-mesh releases (on by default; turned off in Settings or with --no-update-check).
ALTER TABLE settings ADD COLUMN check_updates INTEGER NOT NULL DEFAULT 1;
`,
	`
-- Persisted sealed flag so routing, sweeps and listing never read overflow pages of envelopes.body, plus hot-path indexes.
ALTER TABLE deliveries ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0;
UPDATE deliveries SET sealed = 1 WHERE mail_to IS NOT NULL OR (
	anyone = 0 AND to_member <> from_member AND EXISTS(SELECT 1 FROM envelopes e WHERE e.id = deliveries.envelope_id AND e.body GLOB 'hpke1.*')
);
CREATE INDEX deliveries_device_open ON deliveries(device_id, expires_at) WHERE state IN ('granted','unsure');
CREATE INDEX deliveries_agent_open ON deliveries(agent_id) WHERE state IN ('offered','granted');
CREATE INDEX deliveries_deadline_open ON deliveries(deadline) WHERE state IN ('offered','granted','held');
CREATE INDEX deliveries_expires_open ON deliveries(expires_at) WHERE state IN ('pending','offered','held','granted','unsure');
CREATE INDEX deliveries_project_open ON deliveries(project_id) WHERE state IN ('pending','offered','held','granted','unsure');
CREATE INDEX deliveries_to_member_landed ON deliveries(to_member, expires_at DESC) WHERE state IN ('granted','unsure','recorded','answered','refused','unconfirmed');
CREATE INDEX devices_member ON devices(member_id);
CREATE INDEX sessions_member ON sessions(member_id);
CREATE INDEX enroll_codes_member ON enroll_codes(member_id);
CREATE INDEX audit_at ON audit(at);
CREATE INDEX audit_person ON audit(person, id);
CREATE INDEX exchange_days_recipient ON exchange_days(recipient, day);
`,
];
