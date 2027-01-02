/** Sums reports on a thread of its own, one at a time, so that no message waits for one. */
import { Database } from "bun:sqlite";
import { type ReportQuery, runReport } from "./store/reports";

export interface ReportJob {
	id: number;
	database: string;
	query: ReportQuery;
}

export type ReportReply = { id: number; ok: true; result: unknown } | { id: number; ok: false; message: string };

declare var self: Worker;

let db: Database | undefined;

self.onmessage = (event: MessageEvent<ReportJob>) => {
	const { id, database, query } = event.data;
	try {
		if (!db) {
			db = new Database(database, { readonly: true });
			db.run("PRAGMA busy_timeout = 5000");
		}
		const open = db;
		// One transaction, so that every part of the answer is of the same moment.
		const result = open.transaction(() => runReport(open, query))();
		self.postMessage({ id, ok: true, result } satisfies ReportReply);
	} catch (error) {
		self.postMessage({ id, ok: false, message: error instanceof Error ? error.message : String(error) } satisfies ReportReply);
	}
};
