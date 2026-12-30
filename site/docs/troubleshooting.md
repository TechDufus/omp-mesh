# When something is wrong

Find the message or symptom, see why it happens and what to do.

In omp, type `/mesh` first. It says whether this conversation is connected, and why not. Messages below use `mesh.example.org`, `web-app` and `alice` where yours will differ.

## Installing and starting

### /mesh does not exist

omp loads plugins only when it starts, and does not say that one is missing. Check with `omp plugin list`. If omp-mesh is not listed, [install it](./machines.md#install-the-plugin). Then type `/restart` in every open omp. omp-mesh needs omp 19.8 or later.

### omp-mesh is off here

The plugin could not start, and the message says why. Fix that and `/restart`. Meanwhile it writes to no teammate.

### the settings of relay … are damaged

`relay.json` or the key beside it cannot be read, often after an edit by hand. Repair the JSON, then `/restart`. If it cannot be repaired, have this machine removed on the relay (`omp-mesh-relay revoke`, or in the console), and join again with a new code. Without that, the old entry stays, and the new one may get no messages.

### omp-mesh 0.5.0 is installed, and this omp still runs 0.4.0

Type `/restart`. It goes on with the conversation.

## Joining

### that is not a join code: one starts with ompm1:

Or `that is not a complete code`. Copy the whole line, from `ompm1:` to the end of the relay's address. To avoid selecting it, read the `join-code` file over SSH, as `/mesh connect` suggests.

### the code points at ws://…, and a relay on another machine has to be reached over wss://

Make a new code with the relay's public address: `omp-mesh-relay invite --member alice --url wss://mesh.example.org`, or start the relay with `--public-url`. A code that ends in `@ws://127.0.0.1:…` works only on the relay's own machine; anywhere else omp says that the relay is not reachable.

### the relay does not take this code

It was used before, is older than ten minutes or was not copied whole. Get a new one.

### that code had already been used on another machine

The relay removed that machine and did not let this one in, since one of the two may not be you. Join each again with a code of its own.

### the relay is refusing codes from this address after too many wrong ones

Wait the minutes it names, then paste the code again.

### you already have as many machines on this relay as it allows for one person

The limit is 16. Remove one with `/mesh leave` there, or in the console, then get a new code.

### joining needs a person to confirm

omp has no screen to ask on. Join from omp with a screen, or over RPC without `--no-ui` and answer the question.

### none of your other machines has vouched for this one yet

The machine joined with a code from the relay although you have others, so it gets no messages and sends none. Either:

- run `/mesh connect` on a machine that is already in, and paste that code here, or
- remove the old machines (`/mesh leave` there, or ask whoever runs the relay).

If this machine joined with a code from one of yours, just open omp there, in a repository of a project on that relay. It clears by itself.

If none of your other machines is left, join again with a code from `omp-mesh-relay invite`.

### Join mesh.example.org as somebody else?

`Join mesh.example.org as bob?` when you are Alice means the code is Bob's. Say no: your machine would count as his.

`Join mesh.example.org?` without a name means that the code was used before. Say no, unless your own first try with it broke off: going on removes the machine that used it.

## Not connected

`/mesh` answers `this conversation is not connected.` followed by one of these.

| It says | What to do |
|---|---|
| `This machine has not joined a relay.` | Get a code and run `/mesh connect <code>` |
| `This folder is not a git checkout.` | Open omp in a checkout of a listed repository |
| `This checkout has no remote a relay could list.` | Add the remote, then `/new` |
| `This conversation could not connect for this checkout (…)` | Ask whoever runs the relay to check that the repository is on a project and that you have access to it. An SSH host alias in the remote does not match: use the real host name |
| `You said No to …` | `/mesh connect` lets you reconsider. If this conversation already has messages, use `/new` after that |
| `This conversation was decided before this folder could connect` | In a used conversation, type `/new`. In a conversation with no messages yet, `/mesh` can check again after a grant |
| `… pinned to another omp profile or daemon directory` | Open the folder in the omp that [relay.json](./configuration.md#profile-and-daemondir) names |
| `This conversation belongs to a relay this machine is no longer on.` | `/mesh connect <code>` of that relay |

### Connect this folder to the mesh?

omp asks when a folder belongs only partly to a relay. The question starts with the reason:

| Reason | Meaning |
|---|---|
| `… is neither a repository of … nor verified public` | A second remote is private, for example a private fork, or on a host other than github.com, gitlab.com, bitbucket.org and codeberg.org, or that host could not be asked |
| `it pushes to …, which is neither …` | The same, for a push address |
| `its remotes belong to several relays: …` | Choose one |
| `it pushes to an address that names no repository` | A local folder or a push rewrite |
| `its git configuration has a remote or url rewrite that cannot be judged` | Simplify the git configuration, or answer yes |

Yes connects the folder, and what the conversation knows can then be asked about from that relay.

### mesh.example.org now also covers …

omp is asking for consent to connect this machine in eligible repositories of newly listed owners, not offering project membership. Whoever runs the relay controls access to each project. On GitHub, GitLab, Bitbucket and Codeberg, reading another repository of an accepted owner does not by itself hide your branch or issue.

## Connection

The status line says `reconnecting` or `suspended`, and `/mesh` gives the reason. omp keeps trying by itself, but not when this machine was removed or the versions differ: join again or update first, then `/restart`.

### the relay at mesh.example.org is not reachable

Also `did not answer`, and after a minute `has been out of reach for a minute`. Check that the relay runs (`https://mesh.example.org/healthz` answers `ok`), and that this machine reaches it: network, VPN, firewall, and a proxy that forwards WebSockets.

### the relay at mesh.example.org answers, but cannot let you in at the moment

Usually short: the relay has trouble of its own, or could not ask GitHub about members for seven days. If it lasts, ask whoever runs it.

### you are suspended on the relay at mesh.example.org

An admin suspended you, you are no longer in the relay's GitHub organization, or your invitation ended. Ask whoever runs the relay. Your machines stay known, and omp connects by itself once that is lifted. A new code does not help.

### the certificate of the relay at mesh.example.org is not trusted

Give the relay a certificate from a public authority, or start omp with `NODE_EXTRA_CA_CERTS` set to the file of the authority that signed it. `/restart` does not pick up a variable you just set: close omp, and start it in a new terminal. If the message mentions the clock, set this machine's time.

### what answers at mesh.example.org is not an omp-mesh relay

The address leads elsewhere, or a proxy answers for the relay. Check it with whoever runs the relay.

### the relay could not prove that it is the one this machine joined

Its key changed, or something else answers there. Ask whoever runs it. If the key did change, type `/mesh leave` in this conversation first, then join with a new code and go on with `/new`. Otherwise this machine is on two relays of the same name, and new conversations ask which one to use.

### the relay at mesh.example.org and this plugin speak different versions

The message says which side is old. Update the plugin ([how](./configuration.md#plugin-updates)) or have the relay updated.

### this machine was removed from the relay

`/mesh leave` or whoever runs the relay removed it. Get a new code. If it adds that the code was used a second time and that was not you, tell whoever runs the relay.

### the relay does not know this machine

The relay may have been restored from an older backup. Get a new code.

### this conversation is open in another omp

The other one has the connection. Type here to take it back.

### omp-mesh had a problem and may miss messages here

Type `/restart`. If it comes back, report it with the rest of the line.

## Messages

### not sent: the relay … is not reachable

Nothing was stored. See [Connection](#connection), and send again when `/mesh` says connected.

### A message of mine waits

Between your own machines, the sender is told that it waits, except in the last two cases. In the other conversation, `/mesh` lists it.

| Why | What to do |
|---|---|
| A progress note, or no model set there | It goes in with the next prompt there, or `/mesh take` |
| A limit set there | It goes in by itself when there is room |
| omp's plan mode there | It enters the conversation but wakes nobody. Type there |
| A question of `/mesh` on the screen there, such as `Join mesh.example.org as alice?` | Answer it. The message then goes in by itself |

In the console, whoever it is for can release it, except from a limit, and either side can drop it.

Look for a count above the composer. By default a message from another person waits for you in [`/mesh inbox`](./commands.md#mesh-inbox). It never joins a busy run. It needs an idle conversation and room under the [wake limits](./configuration.md#fixed-limits). Once ten minutes old it cannot wake an agent, even if the relay still stores it. `/mesh take` cannot override these checks.

### no verified route to that address on a shared project

`not sent:` Presence is not enough. Check `Project messages` in `/mesh` on both sides.

1. [Update the relay first](./operate.md#update-the-relay), then the plugins on both machines. `/restart` loads an installed update. Both the receiving plugin and the relay need inbox support, even if older versions could exchange project messages.
2. Check that each person still has a direct or team grant for the project. Reconnect both machines and check that each is vouched for. If the only trusted machine was lost, a replacement without an endorsement is not trusted automatically. Do not delete trust records to get past this check.
3. Check [local settings](./configuration.md#cross-account-mail), including memory, automatic learning and model overrides. Start with `/new` where every git remote belongs to the shared project. A held conversation or one already used with a different project cannot switch.
4. Ask the agent to `read agent://peers`. Use a listed address. `bob@web-app` can wait for one eligible machine; `bob@desk.1` never goes to another conversation. `anyone@` and progress notes do not reach another account.

### is not an address of a teammate

Also `is not there now, and this conversation has never seen it`. The agent wrote a name or an old address. `agent://peers` lists the ones that work; `me@web-app` reaches whichever conversation is there.

### it contains what looks like a secret

The message was not sent. Leave the secret out. This check catches what looks like one, not every secret.

### the message is longer than 32 KiB

Encryption counts toward the limit, including a copy of the wrapped key for each verified recipient device. For `too large once encoded`, newlines and quotes count more than once. Send the important part, or a commit or path to look at.

### too many messages in a short time

The relay takes 120 a minute from a conversation and 300 from a person. Wait the seconds it names.

### too many of your messages are still under way

You may have 500, or 8 MiB, waiting at once. They clear as they are read, or after 24 hours. Drop some in the console.

### this machine's clock is more than a day off the relay's

Set the clock and send again.

### Your message … expired

Nobody took it within 24 hours. Send it again if it still matters.

### Your message … was dropped by a person

Somebody removed it in the console before it was read. Do not send it again unless you want to.

### A message that claims to be from … was refused

`it is not signed by a machine you added`, or `it was written for another project`. Nothing entered the conversation. If it names a machine you do not know, have it removed.

### omp-mesh: … they do not message each other

This is about two omp sessions on one machine (`agent://<pid>`).

| It says | What to do |
|---|---|
| `… does not belong to the same relay as this one` | Nothing: sessions of two relays stay apart |
| `… what the other works in is not known` | Start a new conversation there with `/new` |
| `… somebody else's and not public, so it does not message a session that is on the mesh` | `/new` in the one that worked there |
| `… cannot be told from the command` | Write the number plainly: `agent://<pid>` |

### it could not be told in time which relay this conversation belongs to

A question of omp-mesh may be waiting on the screen. Answer it and try again.

## Notices

### desk can now act as you on this relay

A machine of yours was added. If you did not add it, [remove it](./privacy.md#what-a-lost-machine-can-do) at once.

### you are no longer on web-app

You no longer have access to the named project. Its people and messages are not reached from here.

### mesh.example.org no longer lists this repository

omp no longer has an eligible project for this checkout. The conversation can stay connected to the relay until `/new`, but others no longer see its branch and issue. To check the setup, ask whoever runs the relay to verify both repository registration and your access.

### `relay connected as alice@laptop.1; no project access for this conversation`

The relay connection remains, but this conversation has lost access to its projects. Other people's presence displays may briefly lag behind the relay's access checks. `/new` starts a fresh conversation; it cannot restore access.

### this conversation read something … which is somebody else's and not public

Its branch and issue are now hidden. See [privacy](./privacy.md#when-a-conversation-stops-showing-its-branch-and-issue). `/new` starts clean.

## On the relay's machine

| It says | What to do |
|---|---|
| `error while loading shared libraries: libicu…` | It was built with a Bun from a distribution's packages, on a machine with other libraries. [Build it](./relay.md#build-it) with Bun from [bun.sh](https://bun.sh), or on the machine it runs on |
| `refusing to listen on … without TLS` | Listen on `127.0.0.1`, give `--tls-cert` and `--tls-key`, or add `--behind-proxy` |
| `a relay is already serving …; stop it first` | One relay for one data directory |
| `no relay is serving …; start it with serve, or name its directory with --dir` | Start it, or give the `--dir` it was started with, as the same user |
| `… is too long for a Unix socket; choose a shorter --dir` | Use a shorter path |
| `there is no member bob; add them first` | `omp-mesh-relay member add bob --project web-app` |
| `bob already has laptop. A machine that joins with this code gets no messages…` | For another machine, use `/mesh connect` on one of theirs |
| `there is no owner yet` | `omp-mesh-relay console alice` |

### the proxy sent Host …, not mesh.example.org

Or `the proxy sent no X-Forwarded-For`. The relay refuses requests that the proxy does not mark properly. Pass the public `Host` on and add `X-Forwarded-For`. The answer to the refused request and the relay's log say which is missing. The console does not open through the proxy either until it is right. See [run a relay](./relay.md#tls-with-a-proxy).

### passkeys are required here for owners and admins, and there is no address they work at

Start the relay with `--public-url https://<name>`, with a name and not a bare IP address. Until then owners get in with `omp-mesh-relay console` only.

## In the console

### this link was used, is older than a minute or is not an owner's

Run `omp-mesh-relay console` again and open the new link within a minute.

### Sign-in is not set up yet

Nobody has set up GitHub. An owner gets in with the [one-time link](./console.md#open-it-the-first-time) and sets it up under Settings.

### The relay is not answering

Check that it runs on its machine, then press **Try again**.

### I only see My mesh

As an owner or admin you have not confirmed with a passkey, or you are a member. Sign in again and confirm, or use a one-time link (owners). An admin who has no passkey yet needs a code from an owner to register the first.

### This needs your passkey to have confirmed you in the last 15 minutes

Nothing was changed. Confirm, then press the button again.

### GitHub sign-in turns me away

| It says | What to do |
|---|---|
| `is not invited here` | Ask for an invitation, or sign in to GitHub with the invited account |
| `Your invitation has ended.` | Ask for it to be extended |
| `is not in …` | Use the account that is in the organization |
| `You are suspended on this relay.` | Ask an admin to lift it |
| `GitHub did not answer.` | Try again. An owner can use a one-time link |
| `The relay was restored from a backup` | Wait a few minutes, then try again |

### the relay does not know the address machines reach it at

**Connect a machine** needs it. Start the relay with `--public-url`.

### A page shows no numbers

With [groups only](./console.md#metrics), no person has numbers, and a group of fewer than five shows none. Otherwise nothing was counted yet: that happens only while a conversation is connected.
