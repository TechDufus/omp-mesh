/** Errors as RFC 9457 problem documents, each with a fixed `code`. */

export const PROBLEMS = {
	bad_request: { status: 400, title: "The request is not valid" },
	unauthorized: { status: 401, title: "Sign in first" },
	forbidden: { status: 403, title: "You may not do this" },
	wrong_origin: { status: 403, title: "The request came from another site" },
	fresh_sign_in: { status: 403, title: "Sign in again to do this" },
	passkey_required: { status: 403, title: "Confirm with your passkey" },
	passkey_refused: { status: 403, title: "The passkey was not accepted" },
	other_person: { status: 409, title: "Somebody else is signed in here now" },
	not_found: { status: 404, title: "Not found" },
	id_conflict: { status: 409, title: "This id was used for something else" },
	name_taken: { status: 409, title: "That name is taken" },
	conflict: { status: 409, title: "This cannot be done as things are" },
	last_owner: { status: 409, title: "The last owner stays" },
	too_few_people: { status: 409, title: "Too few people to show their numbers" },
	version_mismatch: { status: 412, title: "Somebody else changed this first" },
	too_large: { status: 413, title: "The request is too large" },
	version_required: { status: 428, title: "Say which version you saw" },
	rate_limited: { status: 429, title: "Too many requests" },
	internal: { status: 500, title: "The relay failed" },
} as const;

export type ProblemCode = keyof typeof PROBLEMS;

export interface Problem {
	type: "about:blank";
	title: string;
	status: number;
	code: ProblemCode;
	/** What happened and what to do about it. */
	detail: string;
}

export class ApiError extends Error {
	constructor(
		readonly code: ProblemCode,
		detail: string,
		readonly status: number = PROBLEMS[code].status,
	) {
		super(detail);
	}
}
