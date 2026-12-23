/** Writes one backup on a thread of its own, so that no message waits for the copy. */
import { writeBackup } from "./store/backup";

export interface BackupJob {
	database: string;
	file: string;
	files: Record<string, string>;
}

/** `code` is the system's, such as `ENOENT`, when it has one. */
export type BackupResult = { ok: true } | { ok: false; message: string; code?: string };

declare var self: Worker;

self.onmessage = (event: MessageEvent<BackupJob>) => {
	const { database, file, files } = event.data;
	try {
		writeBackup(database, file, files);
		self.postMessage({ ok: true } satisfies BackupResult);
	} catch (error) {
		const code: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
		self.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error), code: typeof code === "string" ? code : undefined } satisfies BackupResult);
	}
};
