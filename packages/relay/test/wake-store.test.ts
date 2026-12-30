import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { MAX_RUN_AGE_MS, MESSAGE_TTL_MS, MINUTE } from "@omp-mesh/protocol";
import { deliveryById, Effects, inboxRows, receiptOf, refuseMember, revokeDeliveries, sendsToTell, sweep } from "../src/store/deliveries";
import { MIGRATIONS } from "../src/store/schema";

let db: Database;
const sent = 1000;
const deadline = sent + MAX_RUN_AGE_MS;
const expiry = sent + MESSAGE_TTL_MS;

beforeEach(() => {
	db = new Database(":memory:");
	db.run("PRAGMA foreign_keys = ON");
	for (const migration of MIGRATIONS) db.run(migration);
	db.run(`
		INSERT INTO members(id, name, created_at) VALUES ('a','alice',1), ('b','bob',1);
		INSERT INTO projects(id, name, hidden, created_at) VALUES ('p','web',0,1), ('q','api',0,1);
		INSERT INTO devices(id, member_id, name, key, next_handle, created_at) VALUES ('x','a','desk','k1',2,1), ('y','b','desk','k2',2,1);
		INSERT INTO agents(id, device_id, member_id, agent_key, handle, instance, online, opened_at, last_seen_at)
		VALUES ('alice1','x','a','key','desk.1','i',1,1,1), ('bob1','y','b','key','desk.1','j',1,1,1);
		INSERT INTO envelopes(id, from_member, from_agent, from_device, from_address, from_project, on_project, kind, to_text, project, body, hops, sent_at, sig, fingerprint, accepted_at, expires_at)
		VALUES ('msg','a','alice1','x','alice@desk.1','web',1,'message','bob@web','web','ciphertext',0,${sent},'sig','hash',${sent + MINUTE},${expiry});
		INSERT INTO deliveries(envelope_id, from_member, from_agent, bytes, to_member, anyone, project_id, state, expires_at, mail_to)
		VALUES ('msg','a','alice1',10,'b',0,'p','pending',${expiry},'["y"]');
	`);
});
afterEach(() => db.close());

test("wake timeout follows the signed clock, withdraws an offer once and preserves only a day of preview", () => {
	db.query("UPDATE deliveries SET state='offered', agent_id='bob1', device_id='y', instance='j', deadline=?").run(deadline + 1);
	const fx = new Effects();
	sweep(db, fx, deadline - 1);
	expect(fx.receipts.size).toBe(0);
	sweep(db, fx, deadline);
	sweep(db, fx, deadline + 1);
	expect(fx.gone).toEqual([{ agentId: "bob1", delivery: "msg" }]);
	expect([...fx.receipts]).toEqual(["msg"]);
	expect(sendsToTell(db, "a", "alice1", deadline).map(receiptOf)).toMatchObject([{ id: "msg", state: "expired", timeout: true }]);
	expect(inboxRows(db, ["b"], expiry - 1)).toMatchObject([{ envelope_id: "msg" }]);
	expect(inboxRows(db, ["b"], expiry)).toEqual([]);
});

test.each(["granted", "unsure"])("a %s handover never produces a definite timeout or preview", state => {
	db.query("UPDATE deliveries SET state=?, agent_id='bob1', device_id='y', instance='j', deadline=?").run(state, expiry + MINUTE);
	const fx = new Effects();
	sweep(db, fx, deadline);
	expect(inboxRows(db, ["b"], deadline)).toEqual([]);
	expect(deliveryById(db, "msg")?.state).toBe(state);
	sweep(db, fx, expiry + MINUTE);
	const receipt = receiptOf(deliveryById(db, "msg")!);
	expect(receipt.state).toBe("unconfirmed");
	expect(receipt.timeout).toBeUndefined();
});

test.each(["a", "b", "signer"])("loss of %s permanently removes preview without revising the timeout receipt", who => {
	db.run("INSERT INTO wake_allowances VALUES ('b','a','p'), ('a','b','p'), ('b','a','q')");
	sweep(db, new Effects(), deadline);
	const fx = new Effects();
	if (who === "signer") revokeDeliveries(db, fx, "x", deadline, true);
	else {
		refuseMember(db, fx, who, "p", deadline);
		expect(db.query("SELECT project_id FROM wake_allowances").all()).toEqual([{ project_id: "q" }]);
	}
	expect(inboxRows(db, ["b"], deadline)).toEqual([]);
	expect(fx.receipts.size).toBe(0);
	expect(receiptOf(deliveryById(db, "msg")!)).toMatchObject({ state: "expired", timeout: true });
});
