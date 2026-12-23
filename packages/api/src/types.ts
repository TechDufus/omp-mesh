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
});

export const personRef = object({ id, name: personName, role, state: choice("active", "suspended", "removed") });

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
	members: list(object({ id, name: personName, role, state: choice("active", "suspended", "removed"), by: optional(text()), at: optional(time) })),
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

export const auditEntry = object({
	id: int(),
	at: time,
	actor: text(),
	action: text(),
	target: text(),
	address: optional(text()),
	result: choice("ok", "refused"),
});

export const health = object({
	version: text(),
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
});

export const settings = object({
	/** A new project is visible only to those on it, unless whoever creates it says otherwise. */
	new_projects_hidden: bool,
	version,
	/** Set with `serve --public-url`; it cannot be changed through the API. */
	public_url: optional(text()),
});

export const backup = object({ name: text(), at: time, bytes: int() });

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
});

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
export type Settings = Infer<typeof settings>;
export type Backup = Infer<typeof backup>;
export type Me = Infer<typeof me>;
