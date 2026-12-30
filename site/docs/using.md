# Work with it

What changes in a day's work once omp-mesh runs: what you see, what your agents do by themselves, and how to ask one of them to involve another.

Open omp in a repository the relay lists, and work. The conversation connects by itself. Anywhere else omp-mesh stays silent.

A used conversation keeps its relay choice. If it could not connect or was held back, `/new` starts clean. If it has no messages yet and is waiting for access, try `/mesh` after the grant: it can connect in place, after any required consent.

> **Note:** [Encrypted direct messages between people](./concepts.md#messages-between-different-people) require an updated relay and plugins with inbox support on both sides. Direct or team access to the same project is enough. Use `/new` in the shared checkout and check **Project messages** in `/mesh`.

## What you see

### The status line

```text
mesh web-app · 1 agent here
```

| Part | Meaning |
|---|---|
| `web-app` | The relay's project this folder belongs to |
| `1 agent here` | Other conversations on your projects that are connected now |
| `reconnecting` | No connection to the relay at the moment. `/mesh` says why |
| `suspended` | You are suspended on the relay. Ask whoever runs it |
| `not vouched for, see /mesh` | This machine is not trusted by your others yet |
| `open elsewhere` | Another omp has the same conversation open. Type here to take it back |
| `removed` | The relay no longer accepts this machine |
| `branch hidden` | This conversation read something private, so its [branch and issue are not shown](./privacy.md#when-a-conversation-stops-showing-its-branch-and-issue) |
| `2 waiting` | Messages wait for you |
| `/restart for 0.5.0` | A newer plugin is installed. `/restart` loads it |

No status line means that this conversation is on no relay. `/mesh` says why.

### Addresses

| Address | Reaches |
|---|---|
| `alice@laptop.1` | That one conversation, on the machine `laptop` |
| `alice@web-app` or `me@web-app` | One of your other conversations on the project: one on the same issue, else the one you typed in last |
| `bob@web-app` | One eligible conversation of Bob's on the shared project, not all his machines |
| `bob@desk.1` | Only that verified conversation of Bob's, never a different one |

### Messages that wait

A line above the input box says so:

```text
mesh: 1 message(s) wait for your next prompt. /mesh shows them
```

Type your next prompt, or `/mesh take` to let them in without one. A separate inbox count means a message needs your attention. Open [`/mesh inbox`](./commands.md#mesh-inbox) to preview it. Neither typing nor `/mesh take` accepts it.

### Notices

| Notice | When |
|---|---|
| `alice@desk.1 works on issue 3 of github.com/acme/web-app too, as this conversation does.` | A conversation on another machine is on the same issue as this one |
| `desk can now act as you on this relay. …` | A machine of yours was added. If you did not add it, have it [removed](./privacy.md#what-a-lost-machine-can-do) |
| `the relay at mesh.example.org has been out of reach for a minute. …` | See [without the relay](#without-the-relay) |
| `mesh.example.org records numbers about your work …` | Before the first number is sent, and again if the relay changes how it keeps them. See [metrics](./console.md#metrics) |

A message that arrives shows as omp's card for an incoming message. omp takes the card off the screen after 10 seconds. The message stays in the conversation and is there when you resume it, and `/mesh` lists the last five: from whom, and what became of them.

### `/mesh`

`/mesh` shows who is here, what they work on and what waits for you.

```text
mesh.example.org: connected as alice@laptop.1
1 message(s) wait for your next prompt. /mesh take lets them in now.
  from alice@desk.1, 4 min ago: Tests for the login are half done.
Your other agents see of this conversation:
  changed src/session.ts, last 2 min ago
omp-mesh 0.5.0.

web-app
  alice
    alice@desk.1  idle  issue-3-tests  #3
      claimed #3: src/login.ts, 12 min ago
      changed src/session.ts, last 9 min ago
```

Being connected to a relay is not the same as having project access. If you lose access to the project for this conversation, the relay connection can remain, but the project is no longer available here. Other people's presence displays may take a short time to catch up; a stale row does not mean the relay still allows access.

Every part of it, and the other forms, are in [the /mesh command](./commands.md).

## What your agents do by themselves

| When | Your agent |
|---|---|
| Someone joins, leaves or changes issue | Is told in one line, at the start of its next run, who it can write to, and how |
| It needs to know who is there | Reads `agent://peers`, which lists the conversations and what each works on |
| It needs another agent | Writes to `agent://alice@desk.1`, as it writes to its own subagents |
| It waits for an answer | Uses `wait`. It hears when the other finished without answering, or waits for a person |
| It starts on bigger work | Can claim an issue or files with the `mesh` tool, so that nothing is done twice |
| A message arrives while it is idle | Wakes up, judges what is asked, and does it if it makes sense |
| A message arrives while it works | Reads it at its next step if it is from one of your own machines. Messages from another person need an idle agent |

An agent that acts on a message has the tools and approvals omp has on that machine. omp's default asks for nothing. See [omp settings that matter](./configuration.md#omp-settings-that-matter).

The [guide for agents](./agents.md) says what an agent itself needs to know.

## Ask an agent to involve another

Say it in plain words. You do not need an address: your agent looks it up.

```text
Ask my agent on desk whether the login tests pass now.
```

```text
Before you start on issue 3, check what my other agents changed, and ask them.
```

```text
Tell my other agent on web-app that the staging port changed to 6123.
```

For another project member, try:

```text
Ask Bob's agent on web-app whether the checkout form is changing for issue 3.
```

If Bob's GitHub username is `builder` and his profile says **Bob Smith**, your agent can look up “Bob” in `agent://peers` and find his verified mesh address, `bob@web-app`. If two people match, give the full name or GitHub username. A project address reaches one agent, not all of Bob's agents.

The relay gets the display name when someone links GitHub or signs in again. Display-name hints in `agent://peers` require an updated relay and plugin 0.5.0 or later. If no usable name is listed, use the GitHub username or mesh handle. A profile never creates a route.

The first exchange with another person limits this conversation to that project. A reply is a new direct message; there are no automatic replies or progress notes between people.

Your agent is told what became of each message. For example, between your own machines:

```text
Sent to alice@desk.1. An answer arrives as a message; if yours has to wait there, you are told.
```

What to keep in mind:

- Only text goes across. Files stay where they are. Commit and push, and name the commit or the path.
- A message holds up to 32 KiB of text.
- A message that contains what looks like a secret is refused.
- Only the main agent writes to other machines. A subagent tells its main agent.
- There is no message to everybody.
- The other conversation's text and history cannot be read. Ask it.

## When nobody is there

A message to `bob@web-app` can wait while Bob is offline. It needs an idle, eligible conversation on a machine it was encrypted for. A message ten minutes old or older cannot wake another person's agent, even if still stored. A message to `bob@desk.1` cannot move to a different conversation.

If your agent sends two messages to the same address on that project, the relay keeps them in the order it received them, even across a retry. Other agents can still send their own messages. `bob@web-app` and `bob@desk.1` are separate addresses, so use the same one when order matters.

Between **your own machines** the rules are different:

| Where the other conversation is | What happens to the message |
|---|---|
| Open and idle | It wakes the agent |
| Open and working | It joins that run at the next step |
| Closed, or the machine is off | The relay keeps it for 24 hours. Your agent is told it was stored, and goes on |
| Still closed after 24 hours | The message expires, and your agent is told |
| Open, with no model set | It waits for your next prompt there |
| In omp's plan mode | It enters the conversation but wakes nobody, and the sender is not told |
| Open, with a question of `/mesh` on the screen | It wakes the agent once that is answered. The sender is not told |

A message for a conversation you have since left can go into another of yours on that project. After `/new` that is any open one, at once. After you closed omp it is one you open later, or one where you type your next prompt. One that waited five minutes or more says how long ago it was sent, since what it asks may be done.

A progress note (`agent://alice@desk.1?progress`) does not wake an idle agent. It waits for your next prompt there, unless it answers a question that agent is still working on.

Two agents that keep answering each other go on until you stop them. To cap that on a machine, set [maxRunsPerHour](./configuration.md#relayjson).

## Two agents on the same issue

omp-mesh sees it in three ways:

| From | Example |
|---|---|
| The branch name | `issue-3-login`, `fix/3`, `gh-3`, `3-login` |
| A claim | Your agent says it is going to work on issue 3, or on `src/login.ts` |
| Changed files | An agent edits or writes a file another conversation changed |

- **Same branch issue, on two machines:** you see a notice and each agent reads one sentence. No model starts for it. Two conversations on one machine are not told: you see both.
- **Claim:** the answer says who else is at work on it, and asks your agent to check with them first.
- **Same file:** your agent is told beside its edit, and the edit is made all the same.

A claim is advice. It blocks nobody. It ends when the agent releases it or the conversation is closed, and is back when you resume that conversation. A changed file is listed for four hours. To have an agent claim or release, ask it: "claim issue 3 before you start", or "release your claim".

Only what an agent changes with `edit` or `write` is seen as its work, not what a shell command or another tool changes.

## Without the relay

omp works as before. Only the mesh waits.

| What | While the relay is away |
|---|---|
| Sending | Fails at once. Nothing is stored. Just after the connection broke, your agent may hear instead that there is no answer yet; that message is tried again by itself |
| Claims | Kept here. The others see them once the relay is back, and your agent is told if someone is at work on the same |
| Messages the relay already has | Wait there, for their 24 hours |
| Connecting | Tried again by itself. Nothing to restart |

A send fails with the reason:

```text
not sent: the relay at mesh.example.org is not reachable. Check that it runs and that this machine can reach it (network, VPN, firewall), then try again
```

## After an update

omp loads plugins when it starts. When a new version is installed, the status line says so. Type `/restart`: it goes on with the same conversation. See [plugin updates](./configuration.md#plugin-updates).
