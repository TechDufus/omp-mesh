export const PROTO = 1;

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Largest frame either side accepts, in bytes of JSON text. */
export const MAX_FRAME_BYTES = 64 * 1024;
/** Largest message body, in UTF-8 bytes. */
export const MAX_BODY_BYTES = 32 * 1024;
/** HPKE wraps the content key inside the signed peer-mail body. */
export const PEER_MAIL_PREFIX = "hpke1.";
export const PEER_MAIL_V2_PREFIX = "hpke2.";
/** Most held text that enters a conversation with one prompt. */
export const MAX_HELD_BYTES = 64 * 1024;
/** Most entries of what one conversation works on, and most paths in one of them. */
export const MAX_WORK = 20;
export const MAX_WORK_PATHS = 50;
/** Most waiting messages a `waiting` names; its `count` counts all of them. */
export const MAX_WAITING_ITEMS = 20;

export const HEARTBEAT_MS = 15_000;
/** A connection that stayed silent this long is dead, for either side. */
export const LEASE_MS = 45_000;
/** How long a lost connection still counts as online. */
export const GRACE_MS = MINUTE;
/** After the relay starts, nobody counts as offline for this long: their connections are on the way back. */
export const RELAY_WARMUP_MS = 90_000;

export const MESSAGE_TTL_MS = DAY;
/** An offered message not taken in this time goes to another conversation. */
export const OFFER_MS = 10_000;
/** How long after its expiry a granted message may still be settled. */
export const SETTLE_MS = HOUR;
/** A send without an answer is repeated under the same id this long, then only queried. */
export const RETRY_MS = 2 * MINUTE;
export const CODE_TTL_MS = 10 * MINUTE;
export const RETENTION_MS = 30 * DAY;

/** D19: model runs another person may cause, and all others together, for one recipient. One's own agents have none, unless the person sets one on their machine (D56). */
export const RUNS_PER_SENDER = 6;
export const RUNS_PER_SENDER_WINDOW_MS = 10 * MINUTE;
export const RUNS_TOTAL = 30;
export const RUNS_TOTAL_WINDOW_MS = HOUR;
/** Replies between agents of different people without a person in between. It ends an exchange that has no end of its own. */
export const MAX_HOPS = 30;
/** Replies in a row are counted up to here; a longer exchange goes on and says this. */
export const MOST_HOPS = 1000;
/** An older message of somebody else waits for the person instead of starting a run. One of their own machines' does not (D54). */
export const MAX_RUN_AGE_MS = 10 * MINUTE;

/** Unanswered `anyone@…` questions one conversation may have. */
export const OPEN_ANYONE_PER_PROJECT = 1;
export const OPEN_ANYONE_TOTAL = 3;

/** Messages one conversation, and all of one person's together, may send in a minute. */
export const SENDS_PER_MINUTE = 120;
export const MEMBER_SENDS_PER_MINUTE = 300;
/** What one member may have under way, over all conversations. */
export const MAX_OPEN_MESSAGES = 500;
export const MAX_OPEN_BYTES = 8 * 1024 * 1024;
/**
 * A machine's clock may be this wrong before its messages are refused. A repeated message is caught by its id, which is
 * kept far longer, so this only bounds what a signature found later could be used for.
 */
export const CLOCK_SKEW_MS = DAY;
/** Join codes of one member that may be unused at once. */
export const MAX_OPEN_CODES = 10;
