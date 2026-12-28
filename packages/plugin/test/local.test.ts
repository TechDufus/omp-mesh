import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LocalSessions, localTargets, processStart } from "../src/local";
import { createWorld, type World } from "./git-fixture";

let world: World;
beforeAll(() => {
	world = createWorld();
});
afterAll(() => world.dispose());

test("a session is known while its process lives, and a reused pid is not mistaken for it", async () => {
	const dir = path.join(world.dir, "live");
	const sessions = new LocalSessions(dir);
	sessions.publish({ sessionId: "s", relay: "acme", held: true });
	expect(sessions.get(process.pid)).toEqual({ pid: process.pid, sessionId: "s", relay: "acme", held: true });

	const child = Bun.spawn(["sleep", "30"]);
	const file = path.join(dir, `${child.pid}.json`);
	// The record of an earlier process that had this pid.
	writeFileSync(file, readFileSync(path.join(dir, `${process.pid}.json`)));
	expect(sessions.get(child.pid)).toBeUndefined();
	expect(processStart(child.pid)).toBeDefined();
	expect(processStart(child.pid)).toBe(processStart(child.pid)!);
	child.kill();
	await child.exited;
	expect(processStart(child.pid)).toBeUndefined();

	sessions.withdraw();
	sessions.withdraw();
	expect(sessions.get(process.pid)).toBeUndefined();
});

test.each([
	["write", { path: "agent://4242" }, { pids: [4242], unclear: false }],
	["write", { path: "agent://4242/Helper" }, { pids: [4242], unclear: false }],
	["bash", { command: "echo hi > agent://12; echo yo > agent://34/x" }, { pids: [12, 34], unclear: false }],
	["eval", { code: 'write("agent://12", "hi")' }, { pids: [12], unclear: false }],
	["bash", { command: "echo hi > agent://$PID" }, { pids: [], unclear: true }],
	["bash", { command: "echo hi > agent://${p}" }, { pids: [], unclear: true }],
	["eval", { code: 'write("agent://" + str(pid), "hi")' }, { pids: [], unclear: true }],
	["eval", { code: 'write(f"agent://{pid}", "hi")' }, { pids: [], unclear: true }],
	["bash", { command: 'sh -c "echo hi > \\"agent://12\\""' }, { pids: [12], unclear: false }],
	["bash", { command: "python -c \"write(\\\"agent://\\\" + pid, 'hi')\"" }, { pids: [], unclear: true }],
	["bash", { command: "echo hi > agent://\\`echo 12\\`" }, { pids: [], unclear: true }],
	["bash", { command: "echo hi > agent://1\\2" }, { pids: [], unclear: true }],
	["bash", { command: 'eval "echo hi > agent://12\\`echo 3\\`"' }, { pids: [], unclear: true }],
	["bash", { command: 'eval "echo hi > agent://12\\"3\\""' }, { pids: [], unclear: true }],
	["bash", { command: "echo hi > agent://12`echo 3`" }, { pids: [], unclear: true }],
	["bash", { command: 'echo hi > "agent://12"$REST' }, { pids: [], unclear: true }],
	["bash", { command: "echo hi > agent://1\\\n2" }, { pids: [], unclear: true }],
	["bash", { command: 'echo hi > agent://12""3' }, { pids: [], unclear: true }],
	["bash", { command: "echo hi > agent://12` echo 3`" }, { pids: [], unclear: true }],
	["bash", { command: "printf x > 'agent://'$PID" }, { pids: [], unclear: true }],
	["bash", { command: "P='agent://'; echo hi > $P$PID" }, { pids: [], unclear: true }],
	["bash", { command: "tee agent://*" }, { pids: [], unclear: true }],
	["bash", { command: "tee agent://[1]2" }, { pids: [], unclear: true }],
	["eval", { code: 'write("".join(["agent://", str(pid)]), "x")' }, { pids: [], unclear: true }],
	["eval", { code: 'write("agent://{}".format(pid), "x")' }, { pids: [], unclear: true }],
	["eval", { code: 'to = ("agent://"\n      + str(pid))' }, { pids: [], unclear: true }],
	["bash", { command: `t=$(printf '%s%s' 'agent://' "$pid"); echo hi > "$t"` }, { pids: [], unclear: true }],
	["bash", { command: `awk -F':' -v p="$pid" 'BEGIN { print "hi" > ("agent://" p) }'` }, { pids: [], unclear: true }],
	["bash", { command: `perl -e 'open my $f, ">", "agent://" . $ENV{P}'` }, { pids: [], unclear: true }],
	["bash", { command: `perl -e 'open my $f, ">", "agent://".$p'` }, { pids: [], unclear: true }],
	// Real writes and non-allowlisted commands still trigger (#107).
	["bash", { command: "tee model.ts <<'EOF'\nconst path = `agent://${to}`;\nEOF" }, { pids: [], unclear: true }],
	["bash", { command: "bash <<'EOF'\necho hi > agent://$PID\nEOF" }, { pids: [], unclear: true }],
	["bash", { command: "python3 - <<'EOF'\nwrite(f\"agent://{pid}\")\nEOF" }, { pids: [], unclear: true }],
	["bash", { command: "grep -rn 'agent://${' src > agent://$PID" }, { pids: [], unclear: true }],
	["bash", { command: 'git commit -m "$(echo hi > agent://$PID)"' }, { pids: [], unclear: true }],
	["bash", { command: 'git commit -m "$(echo hi > agent://12)"' }, { pids: [12], unclear: false }],
	["bash", { command: "git commit -m 'foo\\'; echo hi > agent://$PID" }, { pids: [], unclear: true }],
	["bash", { command: "rg --pre='echo hi > agent://$PID' foo src" }, { pids: [], unclear: true }],
	["bash", { command: "git commit -F - <<EOF\n$(echo hi > agent://$PID)\nEOF" }, { pids: [], unclear: true }],
])("localTargets of %s %p", (tool, input, expected) => {
	expect(localTargets(tool, input)).toEqual(expected);
});

test.each([
	["write", { path: "agent://bob@web", content: "see agent://12" }],
	["write", { path: "agent://Helper" }],
	["bash", { command: "echo hi > agent://all; cat agent://peers" }],
	["bash", { command: 'gh pr create -b "\\`agent://peers\\` lists \\"agent://bob@web\\""' }],
	["read", { path: "agent://12" }],
	["bash", { command: "grep -c 'agent://' README.md" }],
	["bash", { command: "grep -rE 'agent://[0-9]+' src" }],
	["bash", { command: 'grep -c "agent://" "$file"' }],
	["bash", { command: "rg 'agent://' . | head" }],
	["bash", { command: "grep 'agent://' .env" }],
	["bash", { command: "printf '%s\\n' 'agent://' > scheme.txt" }],
	["bash", { command: `awk '{print $1}' list | xargs grep "agent://" README.md` }],
	["bash", { command: 'echo "write to agent://<pid>, or read agent://peers"' }],
	["bash", { command: 'git commit -m "explain \\`agent://\\`"' }],
	["eval", { code: 'import re\nre.findall(r"agent://(\\d+)", text)' }],
	["eval", { code: 're.compile("agent://\\\\S+")' }],
	["eval", { code: 'if line.startswith("agent://"):\n    name = line[len("agent://"):]' }],
	// Non-executing command text arguments (#107).
	["bash", { command: "grep -rn 'agent://${' src" }],
	["bash", { command: "rg 'agent://${pid}' src" }],
	["bash", { command: "git commit -F - <<'EOF'\nsee agent://${pid}\nEOF" }],
	["bash", { command: 'git commit -m "handle agent://${pid} and agent://12"' }],
	["bash", { command: "git log --grep 'agent://${pid}'" }],
	["bash", { command: "gh issue create --title 'Fix agent://${pid}' --body 'see agent://${to}'" }],
	["bash", { command: "gh pr create --title 'Fix' --body \"$(cat <<'EOF'\nconst p = `agent://${pid}`;\nEOF\n)\"" }],
])("localTargets of %s %p is nothing", (tool, input) => {
	expect(localTargets(tool, input)).toBeUndefined();
});
