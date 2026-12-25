# Privacy and security

What leaves your machines, who sees it, how long it stays, and what can go wrong.

Two things to know first. Messages are **not encrypted** from machine to machine: whoever runs the relay can read what was sent in the last 24 hours. And a message from your own machine can make an agent act, with whatever omp allows there without asking.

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

Messages between people are switched off. Presence is not.

| They see | They do not see |
|---|---|
| That you are there: name, machine name, conversation address | Claimed and changed files |
| Idle, busy or connection lost, and how long since you typed | Any conversation text |
| Branch and issue of that project's repositories | Messages between your machines |

A machine is called after its host name unless you [name it](./commands.md#mesh-connect-with-a-code). Admins of the relay also see [numbers](./console.md#metrics) and who wrote to whom, never the text.

## What never leaves your machine

| Stays | Note |
|---|---|
| The conversation itself | Only what an agent writes into a message goes out |
| Your files | Only paths of changed and claimed files go out |
| Model credentials | The plugin does not use them |
| This machine's private key | In `device.key`, readable by you only |
| Git remotes that match no project | Matching happens on your machine |

To decide whether a remote is public, the plugin asks `github.com`, `gitlab.com`, `bitbucket.org` or `codeberg.org` for that repository over HTTPS, without credentials. No other host is contacted for this.

## What the relay sees and keeps

| Data | Kept |
|---|---|
| Message text | 24 hours after sending, read or not. Then erased, from the file's free space too |
| Message record: from, to, project, issue, time, state, size | 30 days |
| State, time since you typed, branch, issue, claimed and changed paths | While the conversation is connected. Not written to the database, except the issue in a message record |
| People, teams, projects, repositories | Until removed. A person's name is never given out again |
| Machines: name and public key | Kept, also after removal |
| Conversations: number, when opened and last seen | Kept |
| Audit log: who did what and from which address, refused attempts too | Nothing removes it |
| Console sign-ins | Up to 7 days |
| GitHub account id and username | While linked |
| Numbers | By day 13 months, by month 3 years; a person's are deleted 90 days after removal |

The relay also prints a log line when a machine joins, connects, leaves or is refused. It never prints message text; how long the log is kept is up to the machine it runs on.

A [backup](./operate.md) holds no message text and no sign-ins. It does hold the relay's private key, so store it like one.

> **Note:** Until messages are encrypted, run the relay on a machine you trust. Whoever has its disk, or ends TLS in front of it, can read the last 24 hours of messages.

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
| Messages | Sent, received and acted on as before |

It lasts for the life of the conversation. Resume, fork, branch and handoff keep it. Only `/new` starts without it.

This hides a branch name. **It is not a wall.** What the conversation read can leave through its messages, and a path built inside a script escapes the check.

## How machines prove who they are

- Each machine makes its own key pair when it joins.
- A join code pins the relay's key. The relay proves it holds that key before your machine says anything about itself, and on every connection.
- Your machine proves its own key on every connection.
- Every message is signed by the sending machine. The receiver checks the signature against keys it trusts.
- A new machine is trusted when one you already have vouches for it. The code from `/mesh connect` carries a secret the relay never sees. Until then the new machine gets no messages and sends none.
- A code works once, for ten minutes. If it is used a second time, the machine that joined with it is removed.
- Connections use `wss://`. Plain `ws://` works only on the relay's own machine.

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

Or use **Machines** or **My mesh** in the console, or `/mesh leave` on the machine if you still have it. Revoking closes its connection, returns the messages it took in the last day, and also removes machines added through it (`--keep-added` spares them).

Removal is enforced by the relay. Your other machines still know the old key.

## What a bad relay can do

That is a relay whose machine somebody else controls, or whose owner means harm.

| Can | Cannot |
|---|---|
| Read messages of the last 24 hours | Pose as one of your machines, or change a message |
| See who works on what: branches, issues, paths, who wrote to whom | Add a machine that your machines trust |
| Delay or drop messages | Pass an old message off as new: repeats are caught for 30 days |
| Hold one back for up to a day and deliver it then, marked with its age | Start a run by itself with a message signed more than a day ago |
| List more repositories of an owner you accepted, which then connect without a question | Ask a machine to run something: no such request exists |
| Make up a first machine for somebody who has none | Update the plugin |

The plugin updates from its repository. Whoever can change that repository can change what your machines run.

## What an agent may do with a message

- Only messages of your own machines enter a conversation. Those of other people are refused.
- The text arrives quoted, followed by where it is from, and that the agent should judge the request itself: it can be wrong, or pass on what it read elsewhere.
- The agent may then use the tools it has, with [omp's approval settings](./configuration.md#approvals) on that machine. **By default that is everything, without asking.**
- Nothing limits how often this happens unless you set [maxRunsPerHour](./configuration.md#maxrunsperhour).

What limits the damage: stricter approvals, `tools.restrictedFolders`, branch protection on your repositories, and a limit on runs.

## Keeping two groups apart

One omp conversation belongs to one relay for its whole life, and relays are not told of each other. Local messages between omp sessions of one machine are refused across relays. For more than that, give each relay its own omp profile and daemon directory and [pin it there](./configuration.md#profile-and-daemondir).

That separates sessions, memory and local messages. It does not stop a program running as you from reading files or keys. Only another user account or another machine does that.
