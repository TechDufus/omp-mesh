/** When a person last typed in a conversation, read from its session after a resume. */
import { describe, expect, test } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { lastTyped } from "../src/mesh";

type Message = Extract<SessionEntry, { type: "message" }>["message"];

const base = { id: "1", parentId: null, timestamp: new Date(0).toISOString() };
const user = (timestamp: number, more: object = {}): SessionEntry => ({ ...base, type: "message", message: { role: "user", content: "hi", timestamp, ...more } as Message });
const fromTeammate: SessionEntry = { ...base, type: "custom_message", customType: "irc:incoming", content: "hi", display: true };

describe("when a person last typed", () => {
	test("is the time of their newest prompt", () => {
		expect(lastTyped([user(1000), user(2000, { attribution: "user" })])).toBe(2000);
	});

	test("is not moved by what a teammate, omp or an agent wrote", () => {
		expect(lastTyped([user(1000), fromTeammate, user(2000, { attribution: "agent" }), user(3000, { synthetic: true })])).toBe(1000);
	});

	test("is unknown in a conversation nobody has typed in", () => {
		expect(lastTyped([])).toBeUndefined();
		expect(lastTyped([fromTeammate])).toBeUndefined();
	});
});
