# How it works

The pieces of omp-mesh and the words for them, in the order you meet them.

## The relay

The relay is one program that you host. It keeps a list of you, your machines and your projects, and carries messages between your machines. Every machine connects out to it; the machines do not connect to each other, and nothing needs to listen on them.

The relay keeps its data in one folder, with a SQLite database. It erases the text of a message 24 hours after it was sent. Until then, whoever runs the relay's machine can read it, and so can whoever runs a proxy that ends TLS in front of it.

## Machines

A machine is one computer that runs omp with the omp-mesh plugin and has joined the relay with a code. It has a key of its own, and a name such as `laptop` or `desk`.

The first machine joins with a code made on the relay. Each further one joins with a code from a machine that is already in, so that your machines know each other and the relay cannot add one on its own. See [Connect your machines](./machines.md).

## Conversations and addresses

What you talk to in omp is a conversation. Each one that is connected has an address, and your agents write to it the way omp already writes to subagents: `write agent://<address>`.

| Address | Who gets the message |
|---|---|
| `alice@desk.1` | That one conversation on `desk`. Each new conversation gets the next number, and a number is never used again. Once it has ended, another of your conversations on the project gets its mail, and is told so |
| `alice@web-app` | One of your conversations on the project `web-app`. The relay picks it |
| `me@web-app`, `me@desk.1` | The same, with `me` for your own name |

For `alice@web-app` the relay takes a conversation on the same issue as the sender's, else the one where you typed last, else the most recently active one, else the next one you start.

An agent finds the addresses in `agent://peers`, and you find them with `/mesh`.

## Projects

A project is a name and a list of repositories, set up on the relay. omp connects by itself when you open it in a git checkout of one of them, and stays silent elsewhere. Which checkouts count is under [which folders connect](./machines.md#which-folders-connect).

A conversation keeps its relay, or its lack of one, for life. `/new` starts one that is decided afresh.

## What your other agents see

About each of your conversations, your other agents and you can see:

- its address, and whether it is idle or busy;
- its branch, and the issue number the branch name holds;
- the files it changed, and what it claimed;
- when you last typed there.

Never the text of the conversation. After a conversation has read something private that is not yours, such as another owner's repository, its branch and issue are shown to nobody. Your other agents still see its files and claims. [Privacy and security](./privacy.md) says what the relay records.

## Messages

An agent writes, and the relay stores the message and offers it to the conversation it is for. A message that arrives wakes an idle agent, or joins the run of a busy one at its next step. That agent decides what to do, with the tools and approvals omp has there.

```mermaid
flowchart LR
  W[write] --> S[stored at the relay]
  S --> R[read]
  S --> T[waiting for you]
  T --> R
  T --> E
  R --> A[answered]
  S --> E[expired after 24 hours]
```

| State | What it means |
|---|---|
| Sent | The relay has it, and the other side is there |
| Stored | The other side is not there now. It arrives when you next work there, within 24 hours |
| Waiting | It is there, but does not go in yet: a progress note (sent with `?progress` after the address), or a message for a conversation with no model. Your next prompt there lets it in, and so does `/mesh take`. One that waits for a limit you set goes in by itself when there is room |
| Read | It is in the conversation |
| Answered | The reader wrote back |
| Expired | Nobody took it within 24 hours |
| Not delivered | The other side or the relay refused it, or a person dropped it |
| Unconfirmed | It may or may not have been read: that machine did not come back to say |

The sending agent is told when a message has to wait or cannot be delivered, so that it does not send it again. `/mesh` shows the last messages to you and who read each.

A message holds up to 32 KiB of text. One that contains what looks like a secret is not sent.

Between your own agents nothing limits how long they go on answering each other. Two that do cost model runs until you stop them, or until a [limit you set](./configuration.md#maxrunsperhour). Only a flood is stopped: a conversation can send [120 messages a minute](./configuration.md#fixed-limits).

## Claims

An agent can say what it is going to work on, so that two of your machines do not do the same thing. It uses the `mesh` tool to claim an issue number, or files and folders:

```text
Claimed: issue 3, `README.md` in github.com/acme/web-app. Your person's other agents see it. …
```

The answer also names who else is at work there. A claim is advice and blocks nobody. It ends when the agent releases it, or when its conversation is closed. Files an agent changes with `edit` or `write` are shown to your others without a claim, for four hours.

## When the relay is away

omp goes on working. The status line reads `mesh web-app · reconnecting`, and after a minute a notice says that the relay has been out of reach. A message written meanwhile fails at once:

```text
Failed: alice@desk.2 could not receive the message. not sent: the relay at mesh.example.org is not reachable. Check that it runs and that this machine can reach it (network, VPN, firewall), then try again
```

When the relay is back, machines reconnect by themselves. Messages the relay had already stored are still there.

## Between people

The relay knows members, teams and projects, so that more than one person can use it. If you add another person to a project, each of you sees that the other is there, and on which branch and issue. Messages between different people are built and tested in the relay, and switched off in the plugin until that is safe.
