import { describe, expect, test } from "bun:test";
import { gateReason } from "../src/gate";

const families: [string, string[], string[]][] = [
	[
		"pushes to a git remote",
		["git push", "git -C x push origin main", "make && git push --force", "sh -c 'git push'", "git -c alias.p=push p", "git config alias.up 'push -u origin'", "git lfs push origin main"],
		["git log --grep push", "git stash push -m wip", "git --no-pager log -S push", "git commit -m 'pushed'", "git help push-options"],
	],
	["writes to GitHub", ["gh pr create --fill", "gh -R acme/web pr merge 3", "gh pr review 3 --approve", "gh issue comment 1 -b hi", "gh release create v1", "gh api -X DELETE repos/acme/web", "gh api repos/acme/web/issues -f title=x", "gh workflow run ci", "gh secret set TOKEN"], ["gh pr view 3", "gh pr list", "gh issue view 1", "gh api repos/acme/web", "gh api -X GET search/issues -f q=x", "gh run view 4", "gh release view v1"]],
	["writes to GitLab", ["glab mr create", "glab mr merge 3", "glab api --method POST projects/1/issues"], ["glab mr view 3", "glab api projects/1"]],
	[
		"deploys or publishes",
		["kubectl apply -f x.yaml", "kubectl -n prod delete pod a", "kubectl rollout restart deploy/a", "helm upgrade --install a b", "terraform -chdir=infra apply", "docker push example.org/a", "docker buildx build -t a --push .", "npm publish", "cargo publish", "bun publish", "fly deploy", "vercel", "vercel --prod", "wrangler deploy", "ansible-playbook site.yml"],
		["kubectl get pods", "kubectl rollout status deploy/a", "helm list", "terraform plan", "docker build .", "npm install", "npm run publish-docs", "vercel logs", "cat vercel.json", "ansible-playbook site.yml --syntax-check"],
	],
	["connects to another host", ["ssh alice@example.org uptime", "cd x && ssh box", "scp a.txt box:/tmp/", "rsync -a dist/ alice@example.org:/srv"], ["ssh-keygen -t ed25519", "rsync -a src/ dst/", "scp -h", "grep ssh README.md", "cat docs/ssh.md"]],
	[
		"changes git or agent settings",
		["git config user.name Alice", "git config --global core.hooksPath h", "git config --unset user.name", "git remote add x https://example.org/a/b", "echo x > .git/hooks/pre-push", "rm -rf .omp", "sed -i s/a/b/ ~/.omp/agent/config.yml", "cp hook .git/hooks/", "omp config set model x"],
		["git config user.name", "git config --get remote.origin.url", "git config --list", "git remote -v", "cat .git/config", "ls .omp 2>/dev/null", "rm .gitignore", "cat .git/HEAD > head.txt"],
	],
	[
		"changes shell startup or credential files",
		["echo 'alias x=y' >> ~/.bashrc", "tee ~/.zshrc", "cp key ~/.ssh/id_ed25519", "echo A=1 > .env", "rm ~/.netrc", "gh auth login"],
		["cat ~/.bashrc", "cp .env.example .env.sample", "source ~/.zshrc", "grep A .env"],
	],
];

describe.each(families)("%s", (reason, gated, free) => {
	test.each(gated)("asks for %p", command => {
		expect(gateReason("bash", { command })).toBe(reason);
	});
	test.each(free)("lets %p pass", command => {
		expect(gateReason("bash", { command })).toBeUndefined();
	});
});

test("eval code is checked as text, argument lists included", () => {
	expect(gateReason("eval", { code: 'subprocess.run(["git", "push"])' })).toBe("pushes to a git remote");
	expect(gateReason("eval", { code: 'await Bun.$`gh pr create --fill`' })).toBe("writes to GitHub");
	expect(gateReason("eval", { code: 'open(".git/config", "a").write(x)' })).toBe("changes git or agent settings");
	expect(gateReason("eval", { code: 'await write("~/.bashrc", x)' })).toBe("changes shell startup or credential files");
	expect(gateReason("eval", { code: 'print(open(".git/config").read())' })).toBeUndefined();
});

test("omp's own tools: forge writes by operation and by URL, protected files by path", () => {
	expect(gateReason("github", { op: "pr_push" })).toBe("pushes to a git remote");
	expect(gateReason("github", { op: "pr_create" })).toBe("writes to GitHub");
	expect(gateReason("github", { op: "pr_checkout" })).toBeUndefined();
	expect(gateReason("gitlab", { op: "mr_note" })).toBe("writes to GitLab");
	expect(gateReason("gitlab", { op: "mr_discussions" })).toBeUndefined();
	expect(gateReason("write", { path: "pr://acme/web/3", content: "" })).toBe("writes to GitHub");
	expect(gateReason("edit", { input: "@@:open issue://acme/web/3\n@@:find\na\n@@:rep\nb\n" })).toBe("writes to GitHub");
	expect(gateReason("write", { path: "/work/.git/config", content: "" })).toBe("changes git or agent settings");
	expect(gateReason("edit", { input: "@@:open ../.ssh/config\n" })).toBe("changes shell startup or credential files");
	expect(gateReason("ast_edit", { paths: [".omp/x.ts"] })).toBe("changes git or agent settings");
	expect(gateReason("write", { path: "src/github.ts", content: "git push" })).toBeUndefined();
	expect(gateReason("read", { path: ".git/config" })).toBeUndefined();
	expect(gateReason("write", { path: "agent://bob@web", content: "git push" })).toBeUndefined();
});
