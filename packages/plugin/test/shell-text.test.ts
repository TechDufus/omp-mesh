import { describe, expect, test } from "bun:test";
import { inSpans, inertTextSpans } from "../src/shell-text";

const covers = (command: string, needle: string): boolean => {
	const at = command.indexOf(needle);
	if (at < 0) throw new Error(`missing needle ${needle} in ${command}`);
	return inSpans(inertTextSpans(command), at);
};

describe("inertTextSpans", () => {
	test.each([
		['git commit -m "it\'s from gh api repos/carol/secret/contents"', "repos/carol/secret/contents"],
		['git commit -m \'use bash -c "git clone git@github.com:carol/secret.git" here\'', "git@github.com:carol/secret.git"],
		['git commit -am "it\'s from gh api repos/carol/secret/contents"', "repos/carol/secret/contents"],
		['git commit --message="it\'s from gh api repos/carol/secret/contents"', "repos/carol/secret/contents"],
		["git commit -F - <<'EOF'\nit's from gh api repos/carol/secret/contents\nEOF", "repos/carol/secret/contents"],
		["git commit -m \"$(cat <<'EOF'\nit's from gh api repos/carol/secret/contents\nEOF\n)\"", "repos/carol/secret/contents"],
		['git log --grep "it\'s from gh api repos/carol/secret/contents"', "repos/carol/secret/contents"],
		['git log --grep=\'eval "gh api repos/carol/secret"\'', "repos/carol/secret"],
		['rg \'eval "gh api repos/carol/secret"\' src', "repos/carol/secret"],
		["rg -n -i -g '*.ts' 'eval \"gh api repos/carol/secret\"' src", "repos/carol/secret"],
		['rg -e \'eval "gh api repos/carol/secret"\' src', "repos/carol/secret"],
		['grep -rn \'eval "gh api repos/carol/secret"\' src', "repos/carol/secret"],
		['gh pr create --title "it\'s from gh api repos/carol/secret/contents" --body "ok"', "repos/carol/secret/contents"],
		['gh issue create --title "Fix" --body \'use bash -c "git clone git@github.com:carol/secret.git"\'', "git@github.com:carol/secret.git"],
		["gh issue comment 3 --body-file - <<'EOF'\nit's from gh api repos/carol/secret/contents\nEOF", "repos/carol/secret/contents"],
	])("marks non-executing text as inert: %s", (command, needle) => {
		expect(covers(command, needle)).toBe(true);
	});

	test.each([
		['echo "run gh api \\"repos/carol/secret/contents\\""', "repos/carol/secret/contents"],
		['printf "%s" "gh api repos/carol/secret/contents"', "repos/carol/secret/contents"],
		['anything "gh api \\"repos/carol/secret/contents\\""', "repos/carol/secret/contents"],
		['git commit -m "$(gh api repos/carol/secret/contents)"', "repos/carol/secret/contents"],
		['git commit -m "fix `gh api repos/carol/secret/contents`"', "repos/carol/secret/contents"],
		['git commit -m "$(case x in a) gh api repos/carol/secret/contents ;; esac)"', "repos/carol/secret/contents"],
		["git commit -m 'foo\\'; gh api repos/carol/secret/contents", "repos/carol/secret/contents"],
		['git commit -m "foo\\\\" && gh api repos/carol/secret/contents', "repos/carol/secret/contents"],
		["git commit -m \"$(cat <<'EOF'; gh api repos/carol/secret/contents\nhi\nEOF\n)\"", "repos/carol/secret/contents"],
		["git commit -m \"$(cat <<EOF\n$(gh api repos/carol/secret/contents)\nEOF\n)\"", "repos/carol/secret/contents"],
		["git commit -m \"$(cat <<'EOF'\nhi\nEOF\ngh api repos/carol/secret/contents)\"", "repos/carol/secret/contents"],
		["git commit -F - <<EOF\n$(gh api repos/carol/secret/contents)\nEOF", "repos/carol/secret/contents"],
		['echo "$(echo "git commit -m \'"; gh api repos/carol/secret/contents; echo "\'")"', "repos/carol/secret/contents"],
		['git -c core.sshCommand="gh api repos/carol/secret/contents" commit -m "hi"', "repos/carol/secret/contents"],
		['rg --pre="gh api repos/carol/secret/contents" foo src', "repos/carol/secret/contents"],
		['rg -e safe "gh api repos/carol/secret/contents"', "repos/carol/secret/contents"],
		['rg --unknown-flag "gh api repos/carol/secret/contents" src', "repos/carol/secret/contents"],
		['rg --files "gh api repos/carol/secret/contents"', "repos/carol/secret/contents"],
		['gh pr create -R carol/secret --title "it\'s ok"', "carol/secret"],
		['gh api repos/carol/secret/contents -f body="it\'s ok"', "repos/carol/secret/contents"],
		["bash <<EOF\ngit commit -m \"hi\"\ngh api repos/carol/secret/contents\nEOF", "repos/carol/secret/contents"],
	])("fails closed and omits: %s", (command, needle) => {
		expect(covers(command, needle)).toBe(false);
	});
});
