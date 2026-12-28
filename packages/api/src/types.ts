/**
 * What the API takes and returns. No field anywhere carries message text: the relay sends only what these name.
 */
import { isMemberName, isName, isUuid } from "@omp-mesh/protocol/names";
import { bool, choice, type Infer, int, list, object, optional, text } from "./check";

export const ROLES = ["member", "admin", "owner"] as const;
export const SCOPES = [
	"people:read",
	"people:write",
	"teams:read",
	"teams:write",
	"projects:read",
	"projects:write",
	"machines:read",
	"machines:write",
	"deliveries:read",
	"audit:read",
	"health:read",
	"metrics:read",
] as const;
export const DELIVERY_STATES = ["pending", "offered", "held", "granted", "unsure", "recorded", "answered", "refused", "expired", "unconfirmed"] as const;

export const id = text({ format: "uuid", test: isUuid, max: 36 });
export const personName = text({ pattern: /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/, test: isMemberName });
export const name = text({ pattern: /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/, test: isName });
/** A name a person gives a key: one line, printable. */
export const label = text({ pattern: /^[^\p{Cc}\p{Cf}]{1,64}$/u });
/** Milliseconds since 1970, by the relay's clock. */
export const time = int(0);
export const version = int(1);
export const role = choice(...ROLES);
export const scope = choice(...SCOPES);
/** A clone URL, or `host/owner/repo`. */
export const repository = text({ max: 300 });

export const ref = object({ id, name: text() });

export const reason = object({
	via: choice("direct", "team"),
	team: optional(ref),
	/** Who added them; absent for what was there before this was recorded. */
	by: optional(text()),
	at: optional(time),
});

/** The console's pages, as in `#/<page>`: the only addresses the relay sends a browser back to. */
export const CONSOLE_PAGES = ["overview", "metrics", "people", "teams", "projects", "machines", "deliveries", "audit", "keys", "health", "settings", "me"] as const;

/** A signed-in browser of yours. */
export const browserSession = object({
	id,
	created_at: time,
	seen_at: time,
	/** The family, as the browser names itself: Chrome, Edge, Firefox, Safari or Other. */
	browser: text(),
	/** With the command line's one-time link, or through GitHub. */
	via: choice("link", "github"),
	/** The one asking. */
	current: bool,
});

/**
 * Why a person is suspended, each lifted on its own: an admin's by an admin; `not_in_org` when GitHub says they are
 * back; `invite_ended` by extending the invitation. Whoever has another reason to be here that still holds is not
 * suspended for the last two.
 */
export const SUSPENSIONS = ["admin", "not_in_org", "invite_ended"] as const;

/** Who may sign in: single accounts an admin invites, the members of one organization, or both. */
export const WAYS_IN = ["invited", "organization", "both"] as const;
/** A date of the relay's time zone. */
const day = text({ pattern: /^\d{4}-\d{2}-\d{2}$/ });

/** The GitHub account a person signs in with, and why it lets them in. */
export const githubAccount = object({
	login: text(),
	/** GitHub's number for the account: it stays when the username changes, and is never given to another. */
	account: int(1),
	linked_at: time,
	/** Present when the organization is or was a reason: false once they have left it. */
	organization: optional(bool),
	/** Present when somebody invited them. `ends`: the day their access by it ends. */
	invitation: optional(object({ ends: optional(day), by: optional(text()), at: optional(time) })),
});

export const person = object({
	id,
	name: personName,
	role,
	/** `suspended` by an admin; `removed` people keep their name and nothing else. */
	state: choice("active", "suspended", "removed"),
	version,
	created_at: time,
	machine_count: int(),
	/** Some conversation of theirs is connected. */
	online: bool,
	/** Empty unless `state` is `suspended`, or for a removed person who also was. */
	suspended_for: list(choice(...SUSPENSIONS)),
	github: optional(githubAccount),
});

/** `github` is the username of their linked account, which tells apart people whose names look alike. */
export const personRef = object({ id, name: personName, role, state: choice("active", "suspended", "removed"), github: optional(text()) });

export const personDetail = object({ ...person.shape, teams: list(ref) });

export const conversation = object({
	address: text(),
	state: choice("idle", "busy", "away"),
	issue: optional(object({ repo: text(), number: int(1) })),
});

export const machine = object({
	id,
	name: text(),
	person: ref,
	/** False while another machine of the person has not vouched for it: it gets and sends nothing. */
	vouched: bool,
	created_at: time,
	removed_at: optional(time),
	removed_why: optional(choice("removed", "code_reused", "left")),
	conversations: list(conversation),
	last_seen_at: optional(time),
});

export const team = object({
	id,
	name,
	version,
	created_at: time,
	member_count: int(),
	project_count: int(),
});

export const teamDetail = object({
	id,
	name,
	version,
	created_at: time,
	members: list(object({ id, name: personName, role, state: choice("active", "suspended", "removed"), github: optional(text()), by: optional(text()), at: optional(time) })),
	projects: list(object({ id, name, hidden: bool, by: optional(text()), at: optional(time) })),
});

export const project = object({
	id,
	name,
	repositories: list(text()),
	/** Listed only to those on it. */
	hidden: bool,
	archived: bool,
	version,
	created_at: time,
	/** The caller is on it. */
	mine: bool,
	/** Absent when the caller is neither on it nor an admin. */
	people_count: optional(int()),
	teams: optional(list(ref)),
});

export const delivery = object({
	id,
	sender: object({ person: ref, address: text() }),
	/** The address written to; `recipient` is absent while nobody was chosen for an `anyone@` question. */
	to: text(),
	recipient: optional(ref),
	project: ref,
	kind: choice("message", "progress"),
	state: choice(...DELIVERY_STATES),
	why: optional(text()),
	/** Only while it waits at the relay. */
	waiting: optional(
		object({
			/**
			 * What holds it. `rate`: it goes in by itself once there is room. `replies`: too many in a row without a person.
			 * `other`: anything else. Both of these wait until the recipient's person types or releases it.
			 */
			rule: choice("rate", "replies", "other"),
			since: time,
			/** The conversation it is for, or the person whose conversations may take it. */
			for: text(),
		}),
	),
	sent_at: time,
	/** The text was at most this many KiB. */
	size_kib: choice(1, 4, 16, 32),
});

export const serviceKey = object({
	id,
	name: label,
	scopes: list(scope),
	/** The person it answers for; it ends when they stop being an admin, unless another admin rotated it. */
	maker: ref,
	created_at: time,
	expires_at: time,
	last_used_at: optional(time),
	revoked_at: optional(time),
});

/**
 * What did it: a signed-in person, a service key, a machine, the relay by itself, its command line, or somebody who had
 * not signed in. `unknown` is an entry from before this was recorded that cannot be told apart.
 */
export const ACTOR_KINDS = ["person", "key", "machine", "relay", "cli", "stranger", "unknown"] as const;

export const auditEntry = object({
	id: int(),
	at: time,
	/** What the actor is called; `actor_kind` says what it is, whatever the name reads like. */
	actor: text(),
	actor_kind: choice(...ACTOR_KINDS),
	/** The person who acted, or whose key or machine did. */
	actor_person: optional(id),
	action: text(),
	target: text(),
	address: optional(text()),
	result: choice("ok", "refused"),
});

export const INSTALL_MODES = ["writable", "readonly", "container", "source"] as const;

export const health = object({
	version: text(),
	revision: optional(text()),
	now: time,
	started_at: time,
	public_url: optional(text()),
	connected: object({ people: int(), machines: int(), conversations: int() }),
	people: object({ active: int(), suspended: int(), removed: int() }),
	teams: int(),
	projects: int(),
	machines: object({ active: int(), unvouched: int() }),
	deliveries: object({ open: int(), held: int(), failed_24h: int(), oldest_open_s: optional(int()) }),
	database_bytes: int(),
	backup: optional(object({ name: text(), at: time })),
	/** Present when sign-in with GitHub is on; `problem` says why the hourly comparison stopped or held back. */
	github: optional(object({ who: choice(...WAYS_IN), organization: optional(text()), ok_at: optional(time), problem: optional(text()), waiting: bool })),
	/** People whose invitation ends within two weeks, soonest first. */
	ending: list(object({ person: ref, github: optional(text()), ends: day })),
	/**
	 * Requests refused since the relay started because the proxy in front does not pass the public `Host` and
	 * `X-Forwarded-For`; absent when there were none. `problem` is the latest.
	 */
	proxy: optional(object({ refused: int(1), at: time, problem: text() })),
	passkeys: object({
		/** Owners and admins need one, as on every relay but a plain loopback one. */
		required: bool,
		/** Where a browser can use them; absent when the relay has no address they work at. */
		origin: optional(text()),
		/** Passkeys registered for another address, which cannot be used. */
		elsewhere: int(),
		/** Owners and admins with none that works here. */
		without: list(ref),
	}),
	/** Release update status; checks GitHub Releases daily when enabled, never storing untrusted text or links. */
	update: object({
		enabled: bool,
		/** True when `--no-update-check` prevents checks on this relay. */
		forced_off: optional(bool),
		/** How this binary is installed: determines whether an operator updates in place or rolls a container image. */
		install: choice(...INSTALL_MODES),
		target: optional(text()),
		latest: optional(text()),
		published_at: optional(time),
		available: bool,
		checked_at: optional(time),
		problem: optional(text()),
	}),
});

export const USAGE_MODES = ["people", "groups"] as const;
/** The longest range a report covers: what is kept, four years. */
export const MAX_REPORT_DAYS = 1500;
/** An IANA time zone, such as `Europe/Berlin`. */
export const timeZone = text({ max: 64 });
/** A day in the relay's time zone, `YYYY-MM-DD`. */
export const date = text({ pattern: /^\d{4}-\d{2}-\d{2}$/ });

export const settings = object({
	/** A new project is visible only to those on it, unless whoever creates it says otherwise. */
	new_projects_hidden: bool,
	/** Numbers per person, or only as sums of groups: `groups` stops the collection per person. */
	metrics: choice(...USAGE_MODES),
	/** Which day a number belongs to. Days already recorded stay as they are when it changes. */
	time_zone: timeZone,
	/** Check GitHub Releases daily for newer omp-mesh versions. */
	check_updates: bool,
	/** True when `--no-update-check` was passed on `serve`, overriding `check_updates`. */
	check_updates_locked: optional(bool),
	version,
	/** Set with `serve --public-url`; it cannot be changed through the API. */
	public_url: optional(text()),
});

const counts = {
	/** Seconds with a connected conversation; several at once count once. An idle open laptop counts: not working time. */
	open_s: int(),
	/** Conversations first used in the range. */
	conversations: int(),
	prompts: int(),
	runs: int(),
	/** Seconds a run of the main agent was open, waiting for an approval included. */
	run_s: int(),
	started_by_message: int(),
	/** An upper bound: a run a message joined cannot be split. */
	joined_by_message: int(),
	/** Sends stopped because they held a secret. */
	secrets: int(),
	/** Tool calls the plugin's gate refused. */
	gated: int(),
	/** Messages to another person, at the time they were sent. */
	sent: int(),
	/** Messages of another person that reached a conversation. */
	received: int(),
	/** Sent messages that got a reply. */
	got_reply: int(),
	/** Sent messages that nobody read in time. */
	expired: int(),
	refused: int(),
	/** Messages that waited for their recipient to type. */
	held: int(),
	/** Sends or runs a limit stopped. */
	limits: int(),
	/** Times the same issue as somebody else's was detected, from branch names. */
	same_issue: int(),
	/** Tool calls omp reported. */
	tool_calls: int(),
	subagents: int(),
	/** Model calls omp reported; the advisor's cannot be seen. */
	calls: int(),
	input_tokens: int(),
	output_tokens: int(),
	cache_read_tokens: int(),
	cache_write_tokens: int(),
	/** At list price, in millionths of a dollar; not an invoice. */
	cost_microusd: int(),
	/** Calls that have no price, which `cost_microusd` leaves out. */
	unpriced_calls: int(),
};
export const numbers = object(counts);

export const metricsDay = object({
	date,
	/** The first and last typing or work of the day; only in one person's report, and only for days kept as days. */
	first_at: optional(time),
	last_at: optional(time),
	...counts,
});

const range = object({ from: date, to: date });

export const modelNumbers = object({
	model: text(),
	/** Of runs a message started. */
	caused: bool,
	calls: int(),
	input_tokens: int(),
	output_tokens: int(),
	cache_read_tokens: int(),
	cache_write_tokens: int(),
	cost_microusd: int(),
	unpriced_calls: int(),
});

export const modelDay = object({
	date,
	model: text(),
	calls: int(),
	/** Input, output, cache read and cache write together. */
	tokens: int(),
	cost_microusd: int(),
});

/** One of the fixed tool kinds or agent kinds, and how often. */
export const kindCount = object({ kind: text(), n: int() });

/** `id` is absent for a project that is gone or that you may not know: "a former project". */
export const projectNumbers = object({ id: optional(id), name: text(), ...counts });

/** Time to a reply in coarse steps: replies that took at most `upto_s`, and more than the step before. */
export const replyBucket = object({
	/** Absent for the last step, which has no end. */
	upto_s: optional(int()),
	auto: int(),
	other: int(),
});

export const exchanged = object({
	/** Absent for somebody whose numbers were deleted. */
	id: optional(id),
	name: text(),
	/** Messages that reached them from this person, and this person from them. */
	to_them: int(),
	from_them: int(),
});

export const machineNumbers = object({
	id,
	name: text(),
	omp: optional(text()),
	plugin: optional(text()),
	system: optional(text()),
	last_day: date,
});

export const metricsReport = object({
	/** Whose numbers: `id` is absent for the relay. */
	of: object({ kind: choice("person", "team", "project", "relay"), id: optional(id), name: text() }),
	from: date,
	to: date,
	/** The same number of days right before, which `before` sums. */
	previous: range,
	time_zone: timeZone,
	/** How numbers are collected now. In `groups`, nothing is recorded per person. */
	collecting: choice(...USAGE_MODES),
	totals: numbers,
	before: numbers,
	/** Days with any typing, work or message. */
	active_days: int(),
	/** One per day of the range, oldest first. */
	days: list(metricsDay),
	models: list(modelNumbers),
	/**
	 * By day and model, oldest first, runs caused by messages and others together; the same days as `days`, and a day
	 * without calls has no entries.
	 */
	model_days: list(modelDay),
	tools: list(kindCount),
	agents: list(kindCount),
	/** By project; a conversation on several counts in each. Empty in a project's own report. */
	projects: list(projectNumbers),
	replies: list(replyBucket),
	/** The step the middle reply fell in, its upper end: approximate. Automatic replies and others apart. */
	auto_reply_median_s: optional(int()),
	reply_median_s: optional(int()),
	/** With whom, as counts; only in one person's report. */
	exchanged: list(exchanged),
	/** Machines used in the range; only in one person's report. */
	machines: list(machineNumbers),
});

export const metricsRow = object({
	id: optional(id),
	name: text(),
	totals: numbers,
	before: numbers,
	active_days: int(),
	/** The latest typing or work; only for people. */
	last_at: optional(time),
});

export const metricsTable = object({
	from: date,
	to: date,
	previous: range,
	time_zone: timeZone,
	collecting: choice(...USAGE_MODES),
	/** With only groups recorded, teams and projects of fewer than five people have no row. */
	rows: list(metricsRow),
});

export const backup = object({ name: text(), at: time, bytes: int() });

/** What the signed-out page may know; nothing else about the relay. */
export const signInOptions = object({
	/** Present when sign-in with GitHub is on. */
	github: optional(object({ who: choice(...WAYS_IN), organization: optional(text()) })),
});

/** A GitHub account somebody invited that has not signed in yet. */
export const invitation = object({
	id,
	login: text(),
	/** GitHub's numeric id: whoever takes the login over later is not invited. */
	account: int(1),
	projects: list(ref),
	teams: list(ref),
	ends: optional(day),
	by: text(),
	at: time,
});

export const githubState = object({
	/** The GitHub server this relay talks to, set with `serve --github-url`. */
	server: text(),
	/** Where GitHub may send people back to; an app registered by hand needs these as its callback URLs. */
	callbacks: list(text()),
	/** Absent while sign-in with GitHub is off. */
	app: optional(
		object({
			who: choice(...WAYS_IN),
			/** Absent when only invited accounts may sign in: such an app needs no permission and no installation. */
			organization: optional(text()),
			slug: text(),
			/** The app's own page at GitHub. */
			url: text(),
			/** Where its owner edits it; making it public is under "Advanced" there. */
			settings_url: text(),
			install_url: optional(text()),
			/** With an organization: it was last seen installed there, allowed to read members. */
			installed: optional(bool),
			/** As it was registered; absent for an app entered by hand. Invited accounts need a public one. */
			public: optional(bool),
		}),
	),
	/** When the members were last compared, whatever came of it. */
	checked_at: optional(time),
	/** When GitHub last answered all of it. */
	ok_at: optional(time),
	/** Why the last comparison did not do all it should, and what to do. */
	problem: optional(text()),
	/** New connections of linked people wait, because GitHub has not answered for 7 days, or since a restore. */
	waiting: bool,
	/** No longer in the organization, but too many at once, or an owner, to suspend without a word: `github.check` with `allow`. */
	held_back: list(object({ person: ref, role, github: optional(text()) })),
	/** People with a linked GitHub account. */
	linked: int(),
});

/** How a visit to GitHub ended, as `session.visit` tells the browser that made it. A successful sign-in has none. */
export const GITHUB_OUTCOMES = [
	"linked",
	/** The app is registered; it still has to be installed on the organization. */
	"created",
	"installed",
	"cancelled",
	/** Too late, already used, or started in another browser. */
	"expired",
	/** Only the organization's members may sign in. */
	"not_member",
	/** Neither invited nor a member. */
	"not_invited",
	/** The invitation is over. */
	"invite_ended",
	/** Invited to the organization, not yet accepted. */
	"pending",
	/** By an admin. */
	"suspended",
	"removed",
	/** That GitHub account is linked to somebody else here. */
	"taken",
	/** This person is linked to another GitHub account. */
	"already_linked",
	"not_set_up",
	"not_installed",
	/** A restored relay lets nobody in through GitHub before one comparison has succeeded. */
	"waiting",
	"unreachable",
	/** GitHub refuses the relay's app. */
	"app_refused",
	/** The app was registered under another account than the organization named. */
	"wrong_organization",
	/** The session that started this has ended. */
	"session_ended",
	"rate_limited",
] as const;
export type GithubOutcome = (typeof GITHUB_OUTCOMES)[number];

export const me = object({
	id,
	name: personName,
	role,
	version,
	signed_in_at: time,
	/** When the session ends unless used again. */
	expires_at: time,
	/** Until then the session may give rights, make keys and join codes. */
	fresh_until: time,
	/** What this session may do now: `member` for an owner or admin who has not confirmed with a passkey yet. */
	rights: role,
	github: optional(githubAccount),
	passkeys: object({
		/** This person is an owner or admin here, where that takes a passkey. */
		required: bool,
		/** This session was made with the command line's link, or confirmed with a passkey. */
		confirmed: bool,
		/** Passkeys of theirs that work at the relay's address. */
		registered: int(),
		/**
		 * Where a browser can use passkeys. Absent when the relay has no address they work at: it needs an https
		 * `--public-url` with a name, not a bare address.
		 */
		origin: optional(text()),
	}),
});

/** A base64url value of the browser's WebAuthn answers, bounded. */
const encoded = (max: number) => text({ pattern: /^[A-Za-z0-9_-]+$/, max });
export const credentialId = encoded(1364);
export const clientData = encoded(4096);
export const attestationObject = encoded(8192);
export const authenticatorData = encoded(2048);
export const signature = encoded(1024);
export const userHandle = encoded(128);
/** Not limited to the names the standard knows: the browser is told them back as it gave them. */
export const transports = list(text({ pattern: /^[a-z-]{1,32}$/ }), 8);

export const passkey = object({
	id,
	/** What its owner calls it. */
	name: label,
	created_at: time,
	used_at: optional(time),
	/** Its provider keeps a copy elsewhere, as a phone's or a password manager's passkey is. */
	synced: bool,
	/** The name it was registered for, and whether that is the relay's address now; if not, it cannot be used. */
	rp_id: text(),
	here: bool,
});

const allowed = list(object({ id: text(), transports: list(text()) }));

/** What `navigator.credentials.create` is given; binary values are base64url. */
export const passkeyRegistration = object({
	challenge: text(),
	rp: object({ id: text(), name: text() }),
	user: object({ id: text(), name: text(), display_name: text() }),
	/** COSE algorithm numbers, in the order preferred. */
	algorithms: list(int(-65535)),
	exclude: allowed,
	timeout_ms: int(),
});

/** What `navigator.credentials.get` is given. */
export const passkeyConfirmation = object({ challenge: text(), rp_id: text(), allow: allowed, timeout_ms: int() });

export type Role = Infer<typeof role>;
export type Scope = Infer<typeof scope>;
export type Ref = Infer<typeof ref>;
export type Reason = Infer<typeof reason>;
export type Person = Infer<typeof person>;
export type PersonRef = Infer<typeof personRef>;
export type PersonDetail = Infer<typeof personDetail>;
export type Machine = Infer<typeof machine>;
export type Team = Infer<typeof team>;
export type TeamDetail = Infer<typeof teamDetail>;
export type Project = Infer<typeof project>;
export type Delivery = Infer<typeof delivery>;
export type ServiceKey = Infer<typeof serviceKey>;
export type AuditEntry = Infer<typeof auditEntry>;
export type Health = Infer<typeof health>;
export type InstallMode = (typeof INSTALL_MODES)[number];
export type Settings = Infer<typeof settings>;
export type MetricsNumbers = Infer<typeof numbers>;
export type MetricsDay = Infer<typeof metricsDay>;
export type ModelDay = Infer<typeof modelDay>;
export type MetricsReport = Infer<typeof metricsReport>;
export type MetricsRow = Infer<typeof metricsRow>;
export type MetricsTable = Infer<typeof metricsTable>;
export type Backup = Infer<typeof backup>;
export type Me = Infer<typeof me>;
export type Passkey = Infer<typeof passkey>;
export type GithubAccount = Infer<typeof githubAccount>;
export type SignInOptions = Infer<typeof signInOptions>;
export type GithubState = Infer<typeof githubState>;
export type Invitation = Infer<typeof invitation>;
export type BrowserSession = Infer<typeof browserSession>;
export type WayIn = (typeof WAYS_IN)[number];
