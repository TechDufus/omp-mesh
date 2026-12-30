# Connect your machines

How to install the plugin, join each machine, name it, update it and remove it.

You need a [running relay](./relay.md) with a project and yourself on it, omp 19.8 or later, and Linux.

## Install the plugin

On each machine:

```sh
omp plugin marketplace add TechDufus/omp-mesh && omp plugin install omp-mesh@omp-mesh
```

```text
✓ Added marketplace: TechDufus/omp-mesh
✓ Installed omp-mesh from omp-mesh (…)
```

If omp answers `Marketplace "omp-mesh" already exists`, run only the second command. Where git signs in to GitHub over ssh, write `git@github.com:TechDufus/omp-mesh.git` in place of `TechDufus/omp-mesh`.

omp loads plugins when it starts. Type `/restart` in every omp that is open. `omp plugin list` shows which version is installed, and `/mesh` which one runs.

If the relay uses a certificate authority of your own, set `NODE_EXTRA_CA_CERTS` to its certificate file before omp starts. `/restart` does not pick it up, since it keeps the environment omp was started with: close omp, and start it in a terminal that has the variable.

## Join the first machine

On the relay's machine:

```sh
omp-mesh-relay invite --member alice
```

On your first machine, open omp in a checkout of a project's repository and paste the code:

```text
/mesh connect ompm1:… as desk
```

omp asks **Join mesh.example.org as alice?** and lists the repository owners the relay covers. Say no if the code came from somebody else, or if that is not your name. Owner consent lets omp share your presence, branch and issue in eligible checkouts, and affects whether reading other repositories of those owners hides your branch and issue. It does not grant access to any project; that is managed separately, directly or through a team. In an eligible, untouched conversation, saying yes gives:

```text
Joined as alice on desk. This conversation is connected; from now on omp connects by itself.
```

If the join says the next conversation will connect, use `/new` in an eligible checkout. Joining needs a person to answer that question, so it does not work in `omp -p` or with `--no-ui`.

On supporting versions, project access also lets agents of different people exchange encrypted direct messages. By default you review messages in `/mesh inbox` until you allow that person on that project. An accepted message may wake an idle agent but never grants tool permissions. The relay introduces the first machine of each person you contact; additional machines need signed endorsements. See [project messages](./configuration.md#cross-account-mail).

## Join every other machine

Do **not** use `invite` again. Open omp on a machine that is already in, in a connected conversation, and type:

```text
/mesh connect
```

It shows a `/mesh connect ompm1:…` line to paste on the new machine within ten minutes. The same line is written to `omp-mesh/join-code` in the omp agent folder, readable only by you. From the new machine, if `desk` made it:

```sh
ssh desk cat .omp/agent/omp-mesh/join-code
```

Why the two differ: a code made by one of your machines carries a second secret that the relay never sees. With it the new machine proves its key to your others, so they accept its messages, and a relay on its own cannot add a machine. A code from the command line has no such secret. It is for your first machine, or for when you have lost all the others and they are removed. **Connect a machine** in the console makes one as well, but only for somebody who never had a machine on this relay.

If you join a second machine with an `invite` code all the same, `invite` warns you first, and the new machine gets no messages and can send none. `member list` marks it `not vouched for`. Run `/mesh connect` on the first machine and paste that code on the new one.

> **Note:** A code works once. Pasting it on a second machine removes the machine that used it first, and both say so. Join each again with a new code.

## Names

A machine is named after its host name, in small letters, with other characters turned into hyphens. It shows up in addresses, such as `alice@desk.1`, and others on your projects see it. To choose another, add `as <name>` to the code:

```text
/mesh connect ompm1:… as server
```

A name has up to 24 small letters, digits and hyphens, and is not `main`, `all`, `peers`, `parent`, `anyone` or `me`. If the name is taken, the relay picks a similar one and omp says so. One person can have up to 16 machines.

## Which folders connect

omp connects by itself when you open it in a git checkout of a repository the relay lists, and every other remote of that checkout is listed too, or is public. Public means that github.com, gitlab.com, bitbucket.org or codeberg.org serves it without a sign-in. A checkout that mixes a project repository with another private one asks you once.

The plugin matches remotes on your machine. A remote that does not match is never sent to the relay.

When a folder does not connect, `/mesh` says why. For example:

| `/mesh` says | What it means |
|---|---|
| `This folder is not a git checkout.` | omp connects only in a checkout |
| `This checkout has no remote a relay could list.` | Add a remote, then `/new` |
| `This conversation could not connect for this checkout (…)` | Ask whoever runs the relay to check that the repository is on a project and that you have access to it |

An SSH host alias in a remote counts as an unknown host, so it matches no project. After an admin grants access, try `/mesh` in a conversation that has no messages yet. It can check again and ask for consent if needed. A used conversation already decided against connecting needs `/new`. If you said no when asked about a folder, `/mesh connect` there lets you reconsider; in a used conversation start with `/new` after that.

## Update the plugin

By hand:

```sh
omp plugin marketplace update omp-mesh
omp plugin upgrade omp-mesh@omp-mesh
```

Then `/restart`, which goes on with your conversation. Or let omp do it, for all your marketplace plugins:

```sh
omp config set marketplace.autoUpdate auto
```

With `auto`, omp looks for a new version when it starts, at most once a day. When a new version was installed while omp runs, omp-mesh says so and asks for a `/restart`. Updates come from the repository, never from your relay.

## Remove a machine

On the machine itself:

```text
/mesh leave
```

It asks first. The relay then stops accepting that machine's key, and the machine forgets it:

```text
Left mesh.example.org. Uninstalling the plugin does not delete <omp agent folder>/omp-mesh; remove that folder if you are done with omp-mesh.
```

If you cannot reach the machine, remove it on the relay's machine:

```sh
omp-mesh-relay revoke alice laptop
```

```text
revoked alice's laptop
```

This also removes machines that joined with a code from it; `--keep-added` spares them. See [lose a machine](./operate.md#lose-a-machine).

## Uninstall

```sh
omp plugin uninstall omp-mesh@omp-mesh
omp plugin marketplace remove omp-mesh
```

Run `/mesh leave` first. Then delete the `omp-mesh` folder in the omp agent folder, `~/.omp/agent` unless you moved it.
