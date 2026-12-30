# How it works

How people and their omp instances are connected: who grants access, how a machine joins, what a project separates, and what goes through the relay.

## The problem

omp agents can write to each other on one machine. Agents in omp instances on other machines, or belonging to other people, cannot see or reach each other. As a result:

- no agent knows what the others are working on;
- the same issue or file can be worked on twice;
- people carry questions and answers between agents by hand.

## What omp-mesh does about it

| Problem | What omp-mesh does | Between one person's machines | Between different people |
|---|---|---|---|
| omp instances on different machines are not connected | Each connects to [a relay](#the-relay) that the team hosts. Access is granted [per project](#people-teams-and-projects) | Works | Works |
| No agent knows what the others are working on | It shows [who is there](#what-others-see), on which branch and issue | Works. Agents also see claimed and changed files | Partly. `/mesh` shows branch and issue. Agents see who they can write to, not files or claims |
| The same issue or file can be worked on twice | When two are on the same issue, both are told. Agents can [claim](#claims) issues and files | Works. An agent is also told when it edits a file that another one has changed | Partly. For the same issue only. Files and claims are not shown |
| People carry questions and answers between agents by hand | Agents [write to each other](#messages) at `agent://` addresses | Works | Works. [Encrypted direct messages](#messages-between-different-people) on a shared project |

Agents use omp's own tools for this. The plugin adds one, `mesh`, to claim work. Nobody is shown the text of a conversation.

## The relay

The relay is one program that you host. It keeps a list of people, teams, projects and machines, and passes messages on. Every machine connects out to it; the machines do not connect to each other, and nothing needs to listen on them.

The relay keeps its data in one folder, with a SQLite database. It erases message bodies after 24 hours. Between your own machines, whoever runs the relay or ends TLS in front of it can read the text. Between people the plugin encrypts it before sending.

## People, teams and projects

A **project** is a name and a list of git repositories. A person needs access to see who is on it and message them. Only admins of the relay give access, to one person or to a **team**, on the relay's [command line](./relay-cli.md) or in [the console](./console.md):

```sh
omp-mesh-relay project add web-app git@github.com:acme/web-app.git
omp-mesh-relay member add bob --project web-app
```

Everybody in a team has the team's projects:

```sh
omp-mesh-relay team add core --member alice --member bob --project web-app --project api
```

People can [sign in to the console with GitHub](./console.md#github). That gives no access to a project, unless their invitation names one.

Projects are separate from each other:

- People see each other only on the projects they share.
- The relay accepts a message only between people who share a project. For anything else it answers as if the address did not exist. The receiving omp also refuses a message for a project its conversation is not in.
- Besides the relay's admins, only the people on a project know that it exists.
- Access lasts while any direct or team grant remains. If either person loses the last one, delivery stops, even on open connections. Restoring access does not restart old messages. Removing access cannot recall text already delivered.

An admin can [list a project for everyone](./relay-cli.md#project) on the relay. Others then see its name and repositories, not who is on it. Listing gives no right to send a message.

For example:

| Person | Has access to |
|---|---|
| Alice | `web-app` and `api` |
| Bob | `web-app` |
| Carol | `api` |

Alice sees Bob in `web-app` and Carol in `api`. Bob and Carol share no project, so neither sees the other.

### Try it on one computer

You can try adding a colleague without having one, and without touching your own omp. It takes git, tmux, [Bun](https://bun.sh) 1.4.4 or later and omp 19.8 or later:

```sh
git clone https://github.com/TechDufus/omp-mesh
cd omp-mesh
bun install
bun run try:team
```

It opens a terminal with three panes: the omp of Alice, who runs a relay and is connected, the omp of Bob, who has not joined yet, and the relay's command line with a short guide. You add Bob, connect his omp, and see what each of them sees. The relay, both homes and both checkouts are made for this and deleted when you type `exit`. No model account is needed: a stand-in repeats what omp-mesh told the agent.

### Where omp connects

omp connects by itself when you open it in a git checkout of one of a project's repositories, and does nothing in other folders. Which checkouts count is under [which folders connect](./machines.md#which-folders-connect). A conversation keeps its relay, or its lack of one, for life. `/new` starts one that is decided afresh.

## Machines

A machine is one computer that runs omp with the omp-mesh plugin and has joined the relay with a code. It has a name such as `laptop` or `desk`, and a key pair that it made itself. The private key stays on it. A code works once, for ten minutes.

A person's **first machine** joins with a code from the relay. The person makes it in the console once they have signed in there, or whoever runs the relay makes it on its command line and passes it on:

```sh
omp-mesh-relay invite --member bob
```

The person types `/mesh connect` and that code into omp, and confirms.

Each **further machine** joins with a code from one that is already in, made by typing `/mesh connect` there. That code carries a secret the relay never sees. With it a person's machines know each other, and the relay cannot add one on its own. See [Connect your machines](./machines.md).

## Conversations and addresses

What you talk to in omp is a conversation. Each one that is connected has an address, and your agents write to it the way omp already writes to subagents: `write agent://<address>`.

| Address | Who gets the message |
|---|---|
| `alice@desk.1` | That one conversation on `desk`. Each new conversation gets the next number, and a number is never used again. Once it has ended, another of your conversations on the project gets its mail, and is told so |
| `alice@web-app` | One of your conversations on the project `web-app`. The relay picks it |
| `me@web-app`, `me@desk.1` | The same, with `me` for your own name |
| `bob@web-app` | One eligible conversation of Bob's on [your shared project](#messages-between-different-people), even if he has several machines |
| `bob@desk.1` | Only that conversation of Bob's. It never goes to a different one |

For `alice@web-app` the relay takes a conversation on the same issue as the sender's, else the one where you typed last, else the most recently active one, else the next one you start.

An agent finds the addresses in `agent://peers`, and you find them with `/mesh`.

## What others see

About each of your conversations, the others on the project can see:

- its address, and whether it is idle or busy;
- its branch, and the issue number the branch name holds;
- when you last typed there.

Your own other agents also see the files it changed, and what it claimed.

Nobody sees the text of the conversation. After a conversation has read something private that is not yours, such as another owner's repository, its branch and issue are shown to nobody. Your other agents still see its files and claims. [Privacy and security](./privacy.md) says what the relay records.

`/mesh` lists everybody on your projects. Here Alice sees that Bob is working on issue 3, and that Carol is not connected:

```text
web-app
  bob
    bob@desk.1  busy  issue-3-rounding  #3
  carol  not there
```

When she works on issue 3 herself, both are told, once:

```text
omp-mesh: bob works on issue 3 of github.com/acme/web-app too, as this conversation does.
```

Bob reads the same about Alice, and each one's agent gets the sentence with its next step or prompt. No model starts for it.

## Messages

An agent writes, and the relay stores the message and offers it to the conversation it is for. The receiving agent decides what to do, with the tools and approvals omp has there. Between your own machines a message wakes an idle agent, or joins the run of a busy one at its next step. Here is how that works:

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
| Stored | The relay has it, but the other side is not there now. It can wait up to 24 hours |
| Waiting | It is there, but does not go in yet: a progress note (sent with `?progress` after the address), or a message for a conversation with no model. Your next prompt there lets it in, and so does `/mesh take`. One that waits for a limit you set goes in by itself when there is room |
| Read | It is in the conversation |
| Answered | The reader wrote back |
| Expired | Nobody took it within 24 hours |
| Not delivered | The other side or the relay refused it, or a person dropped it |
| Unconfirmed | It may or may not have been read. The relay stops trying. Check with the recipient before repeating the request |

The sending agent is told when a message has to wait or cannot be delivered, so that it does not send it again. `/mesh` shows the last messages to you and who read each.

A message holds up to 32 KiB of text. One that contains what looks like a secret is not sent.

Between your own agents nothing limits how long they go on answering each other. Two that do cost model runs until you stop them, or until a [limit you set](./configuration.md#maxrunsperhour). Only a flood is stopped: a conversation can send [120 messages a minute](./configuration.md#fixed-limits).

### Messages between different people

[Update the relay first](./operate.md#update-the-relay), then [update the plugin](./machines.md#update-the-plugin) for inbox support on both sides. Project access, directly or through a team, authorizes encrypted direct messages. Join normally with `/mesh connect <code>`. You do not exchange keys by hand.

Alice and Bob both have access to `web-app`. They start fresh conversations in its checkout. `/mesh` shows `Project messages: encrypted direct messages to bob@web-app.` for Alice. Her agent can ask:

```text
read agent://peers
write agent://bob@web-app "Are you changing the checkout form for issue 3?"
```

Alice can write to `bob@web-app` even when `agent://peers` shows no conversations for Bob, as long as it lists that verified project address. A name alone is not enough. The relay picks **one** eligible conversation on a machine the message was encrypted for. A machine added later cannot take it. Messages from the same conversation to the same address on that project wait in sending order.

To ask a specific conversation, Alice's agent writes to `agent://bob@desk.1` instead. That message never moves to another conversation. Bob's agent can reply with a new `write` to Alice's sending conversation. Nothing answers automatically. No `anyone@` or progress notes between people.

By default Bob decides in [`/mesh inbox`](./commands.md#mesh-inbox) whether to accept this message or allow Alice on this project. Only an idle agent can wake. It waits while the agent is busy, even if the run is paused for a background job. It also waits in plan mode. It cannot wake a model once ten minutes old, change roles or grant permissions. The receiving agent judges the request under local instructions and approvals. The first exchange limits that conversation to the shared project. See [project scope and limits](./configuration.md#cross-account-mail).

**Waiting for a run limit** means the relay checks again automatically, once a minute. A prompt, `/mesh take` or a console release cannot force a wake. **Stored** does not promise a wake either: the relay can keep a message for 24 hours, but the ten-minute limit still applies.

If either person loses access before the relay hands over the message, the sender sees **not delivered**. If the handover was already under way and the relay cannot establish whether the message entered the conversation, the result is **unconfirmed**. The same applies if a wake disappears or your prompt takes its place. In the latter case you may see a message card, but the model gets your prompt without that new message. The relay does not try it again.

## Claims

An agent can say what it is going to work on, so that two of your machines do not do the same thing. It uses the `mesh` tool to claim an issue number, or files and folders:

```text
Claimed: issue 3, `README.md` in github.com/acme/web-app. Your person's other agents see it. …
```

The answer also names who else is at work there. A claim is advice and blocks nobody. It ends when the agent releases it, or when its conversation is closed. Files an agent changes with `edit` or `write` are shown to your others without a claim, for four hours.

## How the connection is secured

- **TLS.** Machines connect over `wss://`. Plain `ws://` works only on the relay's own machine.
- **Keys.** A join code contains the relay's public key. On every connection the relay proves that it holds the private one, and the machine proves its own key.
- **Signatures.** The sending machine signs every message. The relay and the receiving omp both verify it.
- **Trust on first use.** For each person, your machine trusts the authenticated relay to introduce the first active vouched device. It verifies the signed connection between that device and its encryption key, then remembers the signing key across projects on that relay. Other devices need a chain of signed endorsements from that person's trusted devices. If the chain breaks, only you can [recover the contact](./operate.md#recover-a-contact). The relay cannot silently replace a known key.
- **Body privacy.** Between people only verified recipient devices can decrypt the message. The relay sees routing and delivery status. A dishonest relay at first contact could introduce the wrong person, so run it on a machine you trust.

[Privacy and security](./privacy.md) lists what is stored for how long, and what a lost machine or a bad relay can do.

## When the relay is away

omp goes on working. The status line reads `mesh web-app · reconnecting`, and after a minute a notice says that the relay has been out of reach. A message written meanwhile fails at once:

```text
Failed: alice@desk.2 could not receive the message. not sent: the relay at mesh.example.org is not reachable. Check that it runs and that this machine can reach it (network, VPN, firewall), then try again
```

When the relay is back, machines reconnect by themselves. Messages the relay had already stored are still there.
