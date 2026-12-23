/** The one worker that sums reports, started at the first and kept until the relay stops. */
import type { ReportJob, ReportReply } from "./report-worker";
import type { ReportQuery, ReportResult } from "./store/reports";

/** A compiled relay finds the worker among its own files, by the path it was built from. */
const WORKER = Bun.main.startsWith("/$bunfs/") ? "./report-worker.ts" : new URL("./report-worker.ts", import.meta.url).href;

export class ReportThread {
	readonly #database: string;
	#worker: Worker | undefined;
	#jobs = new Map<number, PromiseWithResolvers<unknown>>();
	#next = 0;

	constructor(database: string) {
		this.#database = database;
	}

	async run<Q extends ReportQuery>(query: Q): Promise<ReportResult<Q>> {
		const worker = (this.#worker ??= this.#start());
		const id = ++this.#next;
		const job = Promise.withResolvers<unknown>();
		this.#jobs.set(id, job);
		worker.postMessage({ id, database: this.#database, query } satisfies ReportJob);
		// The worker answers a query with that query's result.
		return (await job.promise) as ReportResult<Q>;
	}

	#start(): Worker {
		const worker = new Worker(WORKER);
		worker.onmessage = (event: MessageEvent<ReportReply>) => {
			const reply = event.data;
			const job = this.#jobs.get(reply.id);
			this.#jobs.delete(reply.id);
			if (reply.ok) job?.resolve(reply.result);
			else job?.reject(new Error(reply.message));
		};
		worker.onerror = event => this.#end(new Error(event.message));
		return worker;
	}

	#end(why: Error): void {
		this.#worker?.terminate();
		this.#worker = undefined;
		for (const job of this.#jobs.values()) job.reject(why);
		this.#jobs.clear();
	}

	close(): void {
		this.#end(new Error("the relay is stopping"));
	}
}
