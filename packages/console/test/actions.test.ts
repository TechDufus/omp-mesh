import { expect, test } from "bun:test";
import { AUDIT_EVENTS, OPERATION_IDS, operations, PHASE_ONE_ACTIONS } from "@omp-mesh/api";
import { ACTIONS } from "../client/app/actions";

test("every action the audit log can name has words on the console", () => {
	// Reads are not recorded.
	const changes = OPERATION_IDS.filter(id => operations[id].method !== "GET");
	const wordless = [...changes, ...AUDIT_EVENTS, ...PHASE_ONE_ACTIONS].filter(action => !Object.hasOwn(ACTIONS, action));
	expect(wordless).toEqual([]);
});
