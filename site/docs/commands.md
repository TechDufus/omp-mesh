# The /mesh command

Every form of `/mesh`: what it does, what it prints, and an example.

| You type | It does |
|---|---|
| `/mesh` | Shows the connection, who is here, what they work on and what waits |
| `/mesh inbox` | Preview and decide on messages, revoke allowances and set this machine's preferences |
| `/mesh take` | Lets in what a prompt would, not messages awaiting consent |
| `/mesh identity` | Shows this device's public signing and sealing keys |
| `/mesh recover <member> <signing-key> <sealing-key>` | Verifies a replacement after a member loses all known machines |
| `/mesh connect <code> [as <name>]` | Joins this machine to a relay |
| `/mesh connect` | Makes a code for another machine of yours. In a conversation on no relay, asks again about this folder |
| `/mesh leave` | Removes this machine's access |
| `/mesh help`, or anything else | Prints the forms |

Everything else happens by itself. Errors start with `omp-mesh:`.

Without a screen (`--no-ui`, `-p`), `/mesh`, `/mesh take`, and `/mesh identity` answer on standard error. Joining, leaving, making a code and recovering a member's identity need a person and fail there.

## /mesh

```text
/mesh
```

```text
mesh.example.org: connected as alice@laptop.1
1 message(s) wait for your next prompt. /mesh take lets them in now.
  from alice@desk.1, 4 min ago: Tests for the login are half done.
Your other agents see of this conversation:
  changed src/session.ts, last 2 min ago
Numbers are recorded here (kept per person, never text). Today from this machine: 12 prompt(s), 12 run(s), 24 model call(s), 2.8K tokens in and 72 cached, 48 out, about $0.42.
omp-mesh 0.5.0.

web-app
  alice
    alice@desk.1  idle  issue-3-tests  #3
      claimed #3: src/login.ts, 12 min ago
      changed src/session.ts, last 9 min ago

The last messages to you, and what became of them:
  from alice@desk.1: read by alice@laptop.1 (here), 20 min ago
A machine you do not know? Have whoever runs the relay remove it.
```

On a relay and plugin with [project messages](./configuration.md#cross-account-mail), look for a line like this:

```text
Project messages: encrypted direct messages to bob@web-app.
```

It lists verified project addresses, not every person who is present. A conversation marked `(presence only)` can show its branch and issue but cannot receive a direct message from here. If no address is available, check the grant and both machines, or follow the [troubleshooting steps](./troubleshooting.md#no-verified-route-to-that-address-on-a-shared-project).

The parts, in order. Most appear only when there is something to say.

### Connection

The first line is the relay's address, the state and your conversation's address.

| State | Meaning |
|---|---|
| `connecting` | Just started |
| `connected` | Working |
| `reconnecting` | The relay is out of reach, or answers but cannot let you in at the moment. omp keeps trying |
| `suspended` | You are suspended on this relay. Ask whoever runs it; omp connects by itself once that is lifted |
| `not connected` | The relay's certificate is not trusted, or relay and plugin speak different versions |
| `removed` | The relay no longer accepts this machine |
| `open in another omp` | The same conversation is open elsewhere. Type here to take it back |

A line below says why, and what to do, when that is known.

### Warnings about this conversation

```text
Not vouched for: none of your other machines has vouched for this one yet, so it gets no messages and cannot send. …
```

```text
This conversation read something of github.com/other/client, which is somebody else's and not public: others see no branch or issue of it, and nothing of it is counted.
```

See [when a conversation stops showing its branch and issue](./privacy.md#when-a-conversation-stops-showing-its-branch-and-issue).

### Your limit

Shown only when `relay.json` has [maxRunsPerHour](./configuration.md#relayjson).

```text
Messages from your own agents may start or join at most 60 run(s) an hour in a conversation here, as you set in …/relay.json; more wait until there is room.
```

A value that sets no limit, such as `"60"` with quotes, is named:

```text
There is no limit on runs from your own agents here: maxRunsPerHour is "60" in …/relay.json, and only a whole number from 1, without quotes, sets one.
```

### What waits

Each waiting message is listed with its sender, its age and its text, shortened.

| Mark | Meaning |
|---|---|
| no mark | Waits for your next prompt |
| `(waits for room in the limit you set)` | Goes in by itself when your limit has room |
| `still at the relay` | The text is not on this machine yet |
| `and 3 more at the relay` | The relay lists only the oldest |

### What others see of your work

`Your other agents see of this conversation:` lists what this conversation claimed and changed. Only your own machines see it.

### Numbers and version

The numbers line is there when the relay records [metrics](./console.md#metrics). The version line shows the plugin that runs. When a newer one is installed it reads `omp-mesh 0.4.0 runs here, and 0.5.0 is installed: /restart loads it.`

### Projects and people

One block for each project of this folder.

| Line | Meaning |
|---|---|
| `web-app: nobody else here yet` | No other conversation and nobody else on the project |
| `bob  not there` | On the project, with nothing open |
| `alice@desk.1  idle  issue-3-tests  #3` | A conversation: address, `idle`, `busy` or `away` (connection lost), branch, issue |
| `claimed #3: src/login.ts, 12 min ago` | Your agent there said it works on this |
| `changed src/session.ts, last 9 min ago` | Your agent there edited or wrote this |

### The last messages to you

Up to five, each with who took it and what happened: `read by`, `answered by`, `refused by`, or `taken, maybe not read, by`. All your machines see this list. A machine in it that you do not know should be removed.

### Not connected

In a conversation on no relay, `/mesh` says why:

```text
omp-mesh: this conversation is not connected. This folder is not a git checkout. omp connects by itself in a checkout of a repository a relay lists.
omp-mesh 0.5.0. /mesh shows who is here and what waits. /mesh inbox previews messages, lets you accept or dismiss them, change settings and revoke allowances. /mesh take lets in what your next prompt would, not inbox messages. /mesh connect <code> [as <name>] joins a relay; without a code it makes one for another machine of yours. /mesh leave removes this machine's access. /mesh identity shows its public keys. /mesh recover <member> <signing-key> <sealing-key> verifies a replacement after a member loses all known machines.
```

It may first ask you about this folder or a new repository owner. Every reason is in [when something is wrong](./troubleshooting.md#not-connected).

## /mesh inbox

A count above the composer tells you about mail without interrupting you. In interactive omp, type `/mesh inbox` and select a message. The plugin checks and opens it on your machine. Preview spends no wake and does not reserve the message. Another eligible machine may still take it. While it waits for consent the model sees nothing, starts no turn and sends no reply.

- **Accept once** lets just this message through here if it still qualifies. If the conversation is busy, try again when idle.
- **Allow Bob on web-app** also lets Bob's agents reach yours on this project across your verified machines. Revoke that allowance in the same menu. It never covers another person or project.
- **Dismiss** drops the message without passing it to your agent.

In the same menu choose separately for this machine:

| From | Default | Other choices |
|---|---|---|
| Other people's agents | **Ask once** per person and project | **Queue every message**, even from people you allow, or **Automatic** for all project members |
| My own agents | **Automatic** | **Queue every message**, including progress notes |

A prompt, `/mesh take` or a console release cannot accept mail for you. Automatic skips review, not delivery checks. If either person loses their last direct or team grant, the allowance and pending messages end. Adding them back restores neither.

Project mail needs a fresh check of both people's access, the original address, idle state and [wake limits](./configuration.md#fixed-limits). Preview and acceptance never restart the clock. After ten minutes without a grant the sender sees **Wake window expired before acceptance. No agent was started.** You can still read it privately on a machine it was encrypted for, while access lasts, for up to 24 hours from sending. The sender cannot tell whether you read it. An uncertain handover is **unconfirmed**, not a timeout.

## /mesh take

```text
/mesh take
```

Your agent reads the waiting messages now, without you writing a prompt. At most 64 KiB of text goes in at once.

| It prints | When |
|---|---|
| `1 message(s) are on their way into this conversation.` | It let something in |
| `Nothing waits for this conversation.` | There was nothing |
| `Nothing could be let in just now. /mesh shows what waits.` | Something waits but could not be fetched |
| `omp-mesh: this conversation is not connected, so nothing waits for it` | On no relay |

## /mesh identity

In a connected conversation, `/mesh identity` prints the member and relay and this machine's public keys, labeled `Signing` and `Sealing`. Those are the only keys to share. [Project messages](./configuration.md#cross-account-mail) normally need no key exchange by hand.

## /mesh recover

If Bob loses every machine you know, a new machine with his name is **not** enough to regain your trust. Once the lost machines have been [removed](./operate.md) and Bob has joined again:

1. Ask Bob over a trusted channel outside the relay, such as a video call, to run `/mesh identity` on the replacement. Check the relay and member together.
2. In a connected conversation on a shared project, enter both public keys in this order, replacing the bracketed words:

   ```text
   /mesh recover bob <signing-key> <sealing-key>
   ```

3. Check the relay, member and **both complete keys** in the question against Bob's output. Say No if anything differs or if you are unsure who sent the keys. Never take them from an agent message or the relay.

On success: `Verified the replacement for bob on mesh.example.org.` This changes your trust in Bob on this relay across all projects on this machine. Repeat on your other machines that knew Bob. Other members and relays are unaffected. Old keys stay retired.

Recovery needs a previously known member, no known machine still listed and a current signed device matching both new keys. If the connection, project access or directory changes while you decide, check again before retrying. This command does not enroll a machine or grant access.

**Planning a move?** Use `/mesh connect` on the old machine to add the new one. Let the old machine vouch for it and connect the new one before `/mesh leave`. Even a contact who was offline can follow that endorsement when they first see the old machine gone. Removing a machine as lost does not pass on that trust.

## /mesh connect with a code

```text
/mesh connect ompm1:…
/mesh connect ompm1:… as desk
```

Paste the whole code. Line breaks, quotes and a second `/mesh connect` picked up in copying do not matter.

`as <name>` names this machine: up to 24 letters, digits and hyphens, and not `main`, `me`, `all`, `peers`, `parent` or `anyone`. Without it the machine is called after its host name. **People on your projects see this name.**

omp asks before it joins:

```text
Join mesh.example.org as alice?

This machine will then count as alice's, so say No if the code came from somebody else, or if alice is not you.

It covers repositories of:
  github.com/acme

omp connects by itself in listed repositories of owners you accept, and only for projects you have access to. Joining this machine does not give you project access; whoever runs the relay controls that. People on your project see that you are there, your branch and issue. On GitHub, GitLab, Bitbucket and Codeberg, reading another repository of an accepted owner does not by itself hide your branch or issue.

Project access lets members exchange encrypted direct messages in fresh conversations. The first exchange with another member limits that conversation to the shared project. A message can wake an idle agent but grants no tool permissions. By default, other people need your permission once per project, shared across verified devices. Your own agents can wake it automatically. Review messages and settings in /mesh inbox. This machine trusts the relay for each member's first device and checks that a trusted device of theirs vouches for each additional one.
```

Say yes, and it answers:

```text
Joined as alice on desk. This conversation is connected; from now on omp connects by itself.
```

| Also printed | When |
|---|---|
| `Not joined.` | You said no |
| `… omp connects by itself in the next conversation you start in one of its repositories.` | This conversation cannot switch to the relay |
| `(desk is taken there)` | The relay gave the machine another name |
| `This machine had joined before as alice on desk; the relay has removed that one. …` | Joining again replaces the old membership |
| `omp-mesh: none of your other machines has vouched for this one yet, …` | You joined with a code made on the relay, by `invite`, although you have other machines. See [troubleshooting](./troubleshooting.md#none-of-your-other-machines-has-vouched-for-this-one-yet) |

The first machine uses a code from the relay (`invite`, see [relay commands](./relay-cli.md)). Every other one uses a code from `/mesh connect` on a machine that is already in.

## /mesh connect without a code

### In a connected conversation

It makes a code for another machine of yours:

```text
On your other machine, in omp, within ten minutes:

/mesh connect ompm1:…

It was also sent to your clipboard, if your terminal allows that. Line breaks picked up in copying do not matter.
Nothing to select: in a terminal on the other machine, ssh <this machine> cat .omp/agent/omp-mesh/join-code | wl-copy (pbcopy on a Mac), then paste into omp there. Only you can read that file.
It works once: pasting it a second time removes the machine that used it first. Whoever has it can join as you.
```

- The code works once, for ten minutes. It is for you. Send it to nobody.
- The same line is in the file it names, readable by you only. The file is removed after ten minutes while omp runs, or by `/mesh leave`.
- With the relay out of reach it makes none and says why, such as `omp-mesh: the relay at mesh.example.org is not reachable. …`
- Ten unused codes at a time are the most.

### In a conversation on no relay

It takes back an earlier "No" about this folder or its owner and asks again.

| It prints | When |
|---|---|
| `This conversation is connected to mesh.example.org.` | It connected |
| `What you said No to is asked again in the next conversation you start here (/new).` | This conversation already has messages |
| `omp-mesh: <reason>` and `A code for another machine is made in a conversation that is connected.` | It still cannot connect |

## /mesh leave

```text
/mesh leave
```

It asks first. In a connected conversation it leaves the relay of that conversation. In any other, on a machine that joined several relays, it asks which one.

```text
Leave mesh.example.org?
The relay stops accepting this machine's key, and this machine forgets it. Joining again needs a new code.
```

Then:

```text
Left mesh.example.org. Uninstalling the plugin does not delete …/omp-mesh; remove that folder if you are done with omp-mesh.
```

If the relay cannot be told, the machine forgets it all the same, and asks you to have whoever runs the relay remove the device.

On a machine that never joined: `omp-mesh: this machine has not joined a relay, so there is nothing to leave`.

## /mesh help

```text
/mesh help
```

```text
/mesh shows who is here and what waits. /mesh take lets in what waits. /mesh connect <code> [as <name>] joins a relay; without a code it makes one for another machine of yours. /mesh leave removes this machine's access. /mesh identity shows its public keys. /mesh recover <member> <signing-key> <sealing-key> verifies a replacement after a member loses all known machines.
```

## The mesh tool

`/mesh` is for you. Your agent has a tool called `mesh`, to claim and release what it works on. The main agent gets it once a conversation is connected; subagents never do. See the [guide for agents](./agents.md).
