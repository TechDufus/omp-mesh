/**
 * Ninety days of invented numbers for the demo company: weekdays and weekends, a few days off, people who work
 * differently. They are recorded by the relay's own meter, at times the seeder sets. Nobody and nothing here is real.
 */
import type { AgentKind, ToolKind, UsageBatch } from "@omp-mesh/protocol";
import { MINUTE } from "@omp-mesh/protocol";
import type { Hub } from "./hub";

export const DEMO_DAYS = 90;

export interface SeedMachine {
	person: string;
	memberId: string;
	deviceId: string;
	agentId: string;
}

interface Habit {
	/** Hour they usually start, and how many hours a day. */
	start: number;
	hours: number;
	/** How much they ask of their agents. */
	drive: number;
	/** Days of the week they work, Sunday 0; a number below 1 is how often. */
	week: readonly number[];
	/** Models they use, the usual one first. */
	models: readonly string[];
	/** A holiday: this many days ago, and how long. */
	away?: readonly [ago: number, days: number];
}

const WEEKDAYS = [0.04, 1, 1, 1, 1, 0.95, 0.06];
const SONNET = "anthropic/claude-sonnet-4-5";
const OPUS = "anthropic/claude-opus-4-1";
const GPT = "openai/gpt-5";
const GEMINI = "google/gemini-2.5-pro";

const HABITS: Record<string, Habit> = {
	alice: { start: 8, hours: 7, drive: 1, week: WEEKDAYS, models: [SONNET, OPUS] },
	bob: { start: 9.5, hours: 8, drive: 1.2, week: WEEKDAYS, models: [GPT, SONNET] },
	carol: { start: 7, hours: 6, drive: 0.7, week: [0, 1, 1, 1, 1, 0.6, 0], models: [SONNET], away: [64, 9] },
	dave: { start: 11, hours: 8, drive: 1.6, week: [0.15, 1, 1, 1, 1, 1, 0.5], models: [OPUS, SONNET, "other"] },
	erin: { start: 9, hours: 7, drive: 0.9, week: [0, 1, 1, 1, 1, 0.1, 0], models: [SONNET, GEMINI] },
	frank: { start: 10, hours: 5, drive: 0.6, week: WEEKDAYS, models: [GEMINI], away: [20, 5] },
	grace: { start: 8.5, hours: 8, drive: 1.4, week: WEEKDAYS, models: [SONNET, GPT, "other"] },
	heidi: { start: 9, hours: 7, drive: 1, week: WEEKDAYS, models: [SONNET], away: [45, 10] },
	ivan: { start: 13, hours: 7, drive: 0.8, week: [0.4, 1, 1, 1, 1, 0.7, 0.2], models: [GPT] },
	judy: { start: 9, hours: 7, drive: 0.5, week: WEEKDAYS, models: [SONNET] },
	olivia: { start: 10, hours: 4, drive: 0.4, week: [0, 0, 1, 1, 1, 0, 0], models: [GEMINI, SONNET] },
};

/** Millionths of a dollar a token: in, out, read from cache, written to it. `other` has no price. */
const PRICES: Record<string, readonly [number, number, number, number]> = {
	[SONNET]: [3, 15, 0.3, 3.75],
	[OPUS]: [15, 75, 1.5, 18.75],
	[GPT]: [1.25, 10, 0.125, 0],
	[GEMINI]: [1.25, 10, 0.31, 0],
};

/** Who writes to whom about what; each pair shares the project. */
const EXCHANGES: [from: string, to: string, project: string][] = [
	["dave", "bob", "api"],
	["bob", "dave", "api"],
	["alice", "erin", "web-app"],
	["heidi", "carol", "mobile"],
	["frank", "alice", "api"],
	["grace", "dave", "data-pipeline"],
	["judy", "grace", "billing"],
	["erin", "frank", "web-app"],
	["ivan", "heidi", "web-app"],
	["bob", "grace", "infra"],
	["olivia", "judy", "web-app"],
];

/** Public holidays by month and day, and two days the invented company took off, counted back from today. */
const HOLIDAYS = ["12-25", "12-26", "01-01", "05-01"];
const COMPANY_DAYS = [33, 34];

/** The same numbers every time the demo is made. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

/** One batch's worth of work: `amount` is about how many prompts. */
export function inventedWork(rnd: () => number, amount: number, models: readonly string[]): Pick<UsageBatch, "prompts" | "runs" | "run_s" | "started" | "joined" | "secrets" | "gated" | "tools" | "agents" | "models"> {
	const prompts = Math.max(1, Math.round(amount * (0.5 + rnd())));
	const calls = prompts * (3 + Math.floor(rnd() * 9));
	const share = (part: number) => Math.round(calls * part * (0.5 + rnd()));
	const tools: [ToolKind, number][] = [
		["read", share(0.5)],
		["search", share(0.25)],
		["edit", share(0.22)],
		["shell", share(0.2)],
		["eval", share(0.06)],
		["task", share(0.02)],
		["web", share(0.03)],
		["code", share(0.05)],
		["session", share(0.08)],
		["mcp", rnd() < 0.3 ? share(0.04) : 0],
		["other", rnd() < 0.1 ? share(0.02) : 0],
	];
	const agents: [AgentKind, number][] = [
		["task", rnd() < 0.3 ? 1 + Math.floor(rnd() * 5) : 0],
		["scout", rnd() < 0.25 ? 1 + Math.floor(rnd() * 3) : 0],
		["reviewer", rnd() < 0.1 ? 1 : 0],
		["other", rnd() < 0.04 ? 2 : 0],
	];
	const model = rnd() < 0.75 || models.length === 1 ? models[0] : models[1 + Math.floor(rnd() * (models.length - 1))];
	const started = rnd() < 0.12 ? 1 : 0;
	const used = (name: string, n: number, caused: boolean): UsageBatch["models"][number] => {
		const input = Math.round(n * (600 + rnd() * 1800));
		const output = Math.round(n * (150 + rnd() * 500));
		const cache_read = Math.round(n * (4000 + rnd() * 30_000));
		const cache_write = Math.round(n * (rnd() * 2500));
		const price = PRICES[name];
		return {
			model: name,
			caused,
			calls: n,
			input,
			output,
			cache_read,
			cache_write,
			cost_microusd: price ? Math.round(input * price[0] + output * price[1] + cache_read * price[2] + cache_write * price[3]) : 0,
			unpriced: price ? 0 : n,
		};
	};
	return {
		prompts,
		runs: Math.max(1, Math.round(prompts * 0.85)),
		run_s: Math.round(prompts * (40 + rnd() * 160)),
		started,
		joined: rnd() < 0.08 ? 1 : 0,
		secrets: rnd() < 0.01 ? 1 : 0,
		gated: started && rnd() < 0.2 ? 1 : 0,
		tools: tools.flatMap(([kind, n]) => (n > 0 ? [{ kind, n }] : [])),
		agents: agents.flatMap(([kind, n]) => (n > 0 ? [{ kind, n }] : [])),
		models: [used(model, calls, false), ...(started ? [used(model, 2 + Math.floor(rnd() * 6), true)] : [])],
	};
}

/** Records the days up to now. `at` sets the relay's clock, which only goes forward. */
export function seedUsage(hub: Hub, machines: readonly SeedMachine[], at: (time: number) => void): void {
	const { meter } = hub;
	const db = hub.store.db;
	const rnd = random(20_260_101);
	const now = Date.now();
	const byName = db.query<{ id: string }, [string]>("SELECT id FROM projects WHERE name = ?");
	const project = (name: string): string => {
		const found = byName.get(name);
		if (!found) throw new Error(`the demo has no project ${name}`);
		return found.id;
	};
	const memberId = db.query<{ id: string }, [string]>("SELECT id FROM members WHERE name = ?");
	const mine = db.query<{ name: string }, [string]>("SELECT p.name FROM access a JOIN projects p ON p.id = a.project_id WHERE a.member_id = ? ORDER BY p.name");
	const sequence = new Map<string, number>();

	for (let ago = DEMO_DAYS - 1; ago >= 0; ago--) {
		const midnight = new Date(now);
		midnight.setHours(0, 0, 0, 0);
		midnight.setDate(midnight.getDate() - ago);
		const weekday = midnight.getDay();
		const off = HOLIDAYS.includes(`${String(midnight.getMonth() + 1).padStart(2, "0")}-${String(midnight.getDate()).padStart(2, "0")}`) || COMPANY_DAYS.includes(ago);
		const events: { time: number; run: () => void }[] = [];
		const on = (hour: number, run: () => void) => {
			const time = midnight.getTime() + Math.round(hour * 3_600_000);
			if (time <= now) events.push({ time, run });
		};
		const working = new Set<string>();

		for (const [person, habit] of Object.entries(HABITS)) {
			const theirs = machines.filter(machine => machine.person === person);
			const away = habit.away && ago <= habit.away[0] && ago > habit.away[0] - habit.away[1];
			if (theirs.length === 0 || away || rnd() >= habit.week[weekday] * (off ? 0.08 : 1)) continue;
			const member = memberId.get(person)?.id;
			const projects = member ? mine.all(member).map(row => row.name) : [];
			if (!member || projects.length === 0) continue;
			working.add(person);
			const start = habit.start + rnd() * 1.5 - 0.5;
			const hours = Math.max(1, habit.hours * (0.6 + rnd() * 0.6));
			// Slowly more, as a team that takes to it.
			const drive = habit.drive * (0.7 + (0.6 * (DEMO_DAYS - ago)) / DEMO_DAYS);
			const conversations = 1 + Math.floor(rnd() * 2.6);
			for (let i = 0; i < conversations; i++) {
				const machine = theirs.length > 1 && rnd() < 0.25 ? theirs[1] : theirs[0];
				const main = projects[rnd() < 0.7 ? 0 : Math.floor(rnd() * projects.length)];
				const second = projects.length > 1 && rnd() < 0.15 ? projects.find(name => name !== main) : undefined;
				const joined = second ? [main, second] : [main];
				const metered = { agentId: machine.agentId, memberId: member, joined, counted: false };
				const begin = start + (hours / conversations) * i;
				const length = (hours / conversations) * (0.7 + rnd() * 0.3);
				on(begin, () => meter.heartbeat(metered, true, undefined));
				on(begin + length, () => {
					meter.heartbeat(metered, true, undefined);
					meter.count(member, meter.projectIds(joined), { open_s: Math.round(length * 3600) });
				});
				const batches = 1 + Math.floor(rnd() * 3);
				for (let part = 0; part < batches; part++) {
					on(begin + (length * (part + 0.5)) / batches, () => {
						const instance = `00000000-0000-4000-8000-${machine.deviceId.slice(-12)}`;
						const seq = (sequence.get(instance) ?? 0) + 1;
						sequence.set(instance, seq);
						const frame: UsageBatch = {
							t: "usage",
							instance,
							seq,
							age_s: 0,
							projects: joined,
							// The newer omp arrived on most machines some weeks ago.
							omp: ago < 24 && person !== "frank" && person !== "judy" ? "19.8.11" : "19.8.9",
							plugin: ago < 12 && person !== "judy" ? "0.2.0" : "0.1.0",
							system: person === "bob" || person === "heidi" ? "darwin" : "linux",
							...inventedWork(rnd, (4 * drive) / batches, habit.models),
						};
						meter.batch(machine.deviceId, member, frame, () => {});
					});
				}
			}
		}

		for (const [from, to, name] of EXCHANGES) {
			if (!working.has(from) || rnd() < 0.45) continue;
			const sender = memberId.get(from)?.id;
			const recipient = memberId.get(to)?.id;
			if (!sender || !recipient) continue;
			for (let n = 1 + Math.floor(rnd() * 3); n > 0; n--) {
				const hour = (HABITS[from]?.start ?? 9) + rnd() * 6;
				const fate = rnd();
				const id = project(name);
				on(hour, () => meter.count(sender, [id], { sent: 1 }));
				if (fate < 0.05) on(hour + 0.2, () => meter.count(sender, [id], { expired: 1 }));
				else if (fate < 0.08) on(hour + 0.01, () => meter.count(sender, [id], { refused: 1 }));
				else {
					const auto = rnd() < 0.45;
					const took = auto ? 4000 + rnd() * 90_000 : (1 + rnd() ** 2 * 180) * MINUTE;
					if (fate < 0.2) on(hour + 0.02, () => meter.count(recipient, [id], { held: 1 }));
					on(hour + 0.05, () => meter.delivered(sender, recipient, id));
					if (rnd() < 0.65) on(hour + 0.05 + took / 3_600_000, () => meter.replied(sender, recipient, id, took, auto));
				}
				if (rnd() < 0.015) on(hour + 0.1, () => meter.count(sender, [id], { limits: 1 }));
				if (rnd() < 0.04) {
					on(hour + 0.1, () => {
						meter.count(sender, [id], { same_issue: 1 });
						meter.count(recipient, [id], { same_issue: 1 });
					});
				}
			}
		}

		for (const event of events.sort((a, b) => a.time - b.time)) {
			at(event.time);
			event.run();
		}
		meter.flush();
	}
}
