# Privacy and security

What leaves your machines, who sees it, how long it stays, and what can go wrong.

The relay can read messages between **your own machines**. [Messages between different people](./concepts.md#messages-between-different-people) are encrypted end to end on supporting versions. You still trust the relay to introduce each person the first time and enforce project access and your [inbox choices](./commands.md#mesh-inbox). By default you decide whether to let another person wake an idle agent. It gives no tool permissions, but the receiving agent can act with the permissions it already has.

## What your other machines see of a conversation

| Seen | Not seen |
|---|---|
| Its address: your name, the machine's name, a number | The conversation's text and history |
| Idle, busy or connection lost; how long idle; how long since you typed there | Your prompts and its replies |
| Branch and issue | File contents and diffs |
| Issues and files it claimed | Tool calls, commands and their output |
| Paths of files it changed, and when | |
| Messages it sends you | |

Paths and claims are sent only for repositories of your projects. An agent decides what it writes in a message, and that can include anything it has read.

## What other people on a project see

Only the recipient gets the text you send. Other project members see presence, not the exchange.

| They see | They do not see |
|---|---|
| That you are there: name, machine name, conversation address | Claimed and changed files |
| Linked GitHub username and, when available, display name, even while you are offline | GitHub email and bio |
| Idle, busy or connection lost, and how long since you typed | Any conversation text |
| Branch and issue of that project's repositories | Messages between your machines |
| In the console: your role, your GitHub username, and how you came to the project | |

A machine is called after its host name unless you [name it](./commands.md#mesh-connect-with-a-code). Admins of the relay also see [numbers](./console.md#metrics) and who wrote to whom, never the text.

## What never leaves your machine

| Stays | Note |
|---|---|
| The conversation itself | Only what an agent writes into a message goes out |
| Your files | Only paths of changed and claimed files go out |
| Model credentials | The plugin does not use them |
| This machine's private keys | `device.key` for signing and `peer-mail.key` for project messages |
| Git remotes that match no project | Matching happens on your machine |

To decide whether a remote is public, the plugin asks `github.com`, `gitlab.com`, `bitbucket.org` or `codeberg.org` for that repository over HTTPS, without credentials. No other host is contacted for this.

## What the relay sees and keeps

| Data | Kept |
|---|---|
| Message body: encrypted between people, readable between your own machines | 24 hours after sending, read or not. Then erased, from the file's free space too |
| Message record: from, to, project, issue, time, state, size | 30 days |
| State, time since you typed, branch, issue, claimed and changed paths | While the conversation is connected. Not written to the database, except the issue in a message record |
| People, teams, projects, repositories | Until removed. A person's name is never given out again |
| Machines: name and public key | Kept, also after removal |
| Conversations: number, when opened and last seen | Kept |
| Audit log: who did what and from which address, refused attempts too | Nothing removes it |
| Console sign-ins | 7 days at most, 12 hours when unused |
| Passkeys: the public key | Until removed |
| GitHub account id, username and usable display name | While linked. The display name is refreshed on GitHub sign-in |
| Numbers: prompts, runs, tool calls by kind, models with tokens and estimated cost, versions ([the whole list](./console.md#metrics)) | By day 13 months, then by month 3 years. A person's own are deleted 90 days after removal; the sums they are part of stay |

The relay also prints a log line when a machine joins, connects, leaves or is refused. It never prints message text; how long the log is kept is up to the machine it runs on.

A [backup](./operate.md) holds no message text and no sign-ins. It does hold the relay's private key, so store it like one.

> **Note:** Run the relay on a machine you trust. Whoever has its disk can read the last 24 hours of same-person messages. Whoever ends TLS in front of it can read those messages in transit. Neither needs the text to see who wrote to whom.

## When a conversation stops showing its branch and issue

A branch name is free text that an agent can choose. So once a conversation has read something that is **somebody else's and not public**, its branch and issue are no longer shown.

Somebody else's means: not public, and of an owner you did not accept for this relay. On a server other than the four public ones above, only what the relay lists is yours.

| Counts | Does not count |
|---|---|
| Reading files of such a repository | Repositories of owners you accepted |
| Its `pr://`, `issue://`, `mr://` or web addresses | A repository without a remote |
| A command run there, or one that fetches from it (`git clone`, `gh`, `curl`) | Naming its address without reading, as `git remote add` does |
| `@file` mentions and `!` commands that reach it | What you changed yourself in a clone of a public repository |
| A subagent reading it | omp's own files and memory |
| Reading a marked conversation, or one of another relay | A repository whose host could not be asked |
| A checkout whose remote cannot be judged | |

You are told once:

```text
omp-mesh: this conversation read something of github.com/other/client, which is somebody else's and not public. Others no longer see its branch or issue, and nothing of it is counted.
```

| Of this conversation | From then on |
|---|---|
| Branch and issue | Shown to nobody, your own machines included |
| Numbers | Nothing of this conversation is counted |
| Claims and changed files in your projects' repositories | Still go to your own machines |
| Messages between your own machines | Sent, received and acted on as before |
| Messages between people | No longer sent or received in this conversation |

It lasts for the life of the conversation. Resume, fork, branch and handoff keep it. Only `/new` starts without it.

[Project messages](./configuration.md#cross-account-mail) have a stricter check. Reading a repository outside the project or an unrelated transcript can prevent messaging another person even when the branch stays visible.

**This is not a wall.** Text can still leave through messages to your own machines. Some reads escape the check: a path built inside a script, an address kept in a variable or used in a loop, a command piped into a shell, or one given in quotes to a program that is not known to run it. After `bash -c`, `ssh`, `eval` and the like it is seen.

## How machines prove who they are

- Each machine makes its own key pair when it joins.
- A join code pins the relay's key. The relay proves it holds that key before your machine says anything about itself, and on every connection.
- Your machine proves its own key on every connection.
- Every message is signed by the sending machine. The receiver checks the signature against keys it trusts.
- Your first machine joins with a code from the relay. Every later one is trusted only when a machine you already have vouches for it: the code from `/mesh connect` carries a secret the relay never sees. Until then the new machine gets no messages and sends none.
- A code works once, for ten minutes. If another machine tries it again in that time, it is turned away, and the one that joined with it is removed.
- Connections use `wss://`. Plain `ws://` works only on the relay's own machine.

**For other people, trust is established on first use.** Your machine trusts the authenticated relay to identify each person's first active vouched device. It checks that the device signed its encryption key and identity, then remembers the signing key for that person across projects on the relay. A dishonest first introduction can impersonate them. After that, another machine needs a chain of signed endorsements from their trusted devices. The plugin does not accept a replacement just because the previous machine is gone.

For a person's project address, the sender encrypts the body once and seals the key for their verified machines. Only one eligible conversation gets the delivery. An exact address limits it to that machine and conversation. Neither route falls back to plaintext.

## What a lost machine can do

Until you remove it, a stolen or misled machine:

| Can | Cannot |
|---|---|
| Write as you. Your agents act on what it asks, idle ones too | Read your other machines' files, except through what an agent there sends it |
| Take and read messages meant for you. `/mesh` shows which machine read what | Stay connected once you remove it, on an honest relay |
| See what your other conversations work on | |
| Make codes that join more machines as you | |

Remove it at once:

```sh
omp-mesh-relay revoke alice laptop
```

Or use **Machines** or **My mesh** in the console. Removal closes its connection, withdraws its unread messages and also removes machines that joined with a code from it (`--keep-added` spares them). If it was signed in to the console, end that sign-in and remove its passkey under **My mesh** too.

Messages from your own machines that it took in the last day can return to your other conversations. A message from another person cannot go to a device it was not encrypted for or be redirected from an exact address. Revocation cannot erase text or keys already on a machine.

`/mesh leave`, typed on a machine you still have, only takes that one machine off.

Removal is enforced by the relay. Your other machines go on knowing the old key as yours, so what keeps a removed machine out is an honest relay.

## What a bad relay can do

That is a relay whose machine somebody else controls, or whose owner means harm.

| Can | Cannot |
|---|---|
| Read messages between your own machines, including the last 24 hours on disk | Pose as one of your machines, or change a signed message |
| See who works on what: branches, issues, paths, who wrote to whom | Add a machine that your machines trust |
| Delay or drop messages | Pass an old message off as new: its time is signed, and each machine catches repeats for 30 days |
| Hold back a message from one of your own machines for up to a day | Wake your agent with another person's message once it is ten minutes old |
| List more repositories of an owner you accepted, which then connect without a question | Ask a machine to run something: no such request exists |
| Lie about who owns a key at first contact or who is on a project | Silently replace another person's remembered key, decrypt text sealed only to legitimate devices or update the plugin |
| Let a machine back in that you removed, for whoever has its key | |

The plugin updates from its repository. Whoever can change that repository can change what your machines run.

## What an agent may do with a message

- Your own machines can wake an idle agent or join a running one. Between people a verified, fresh project message can wake only an idle agent. It cannot change roles, grant permission or invoke a tool.
- The text arrives quoted, followed by where it is from, and that the agent should judge the request itself: it can be wrong, or pass on what it read elsewhere.
- The agent may then use the tools it has, with [omp's approval settings](./configuration.md#approvals) on that machine. **By default that is everything, without asking.**
- Between your own machines, set [maxRunsPerHour](./configuration.md#maxrunsperhour) to limit this. Messages from other people have [fixed limits](./configuration.md#fixed-limits) that the device checks even if the relay does not.

What limits the damage: stricter approvals, `tools.restrictedFolders`, branch protection on your repositories, and a limit on runs.

## Keeping two groups apart

One omp conversation belongs to one relay for its whole life, and relays are not told of each other. Local messages between omp sessions of one machine are refused across relays. For more than that, give each relay its own omp profile and daemon directory and [pin it there](./configuration.md#profile-and-daemondir).

That separates sessions, memory and local messages. It does not stop a program running as you from reading files or keys. Only another user account or another machine does that.
