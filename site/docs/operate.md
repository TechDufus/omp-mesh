# Back up, update, move

How to keep a relay safe: back it up, restore it, update it, move it, and deal with a lost machine.

The commands below run on the relay's machine, as the relay's user. Add `--dir` if your folder is not the default.

## Back up

While the relay runs:

```sh
omp-mesh-relay backup mesh-backup.db
```

```text
backup written to <folder>/mesh-backup.db
It holds the relay's private key: keep it as safe as the data directory. `restore <file>` puts it back.
```

The running relay writes the file, so its user must be able to write there. With the systemd service, give a path such as `/var/lib/omp-mesh/mesh-backup.db`.

The one file holds members, machines, projects, the relay's key and what was removed. It holds no message text, no console sessions and no join codes. The secrets of signing in with GitHub are not in it either: they are in `github.json` in the data directory. `backup` does not overwrite a file that exists.

Nothing backs up on its own. To have a dated file in the `backups` folder of the data directory, run this from cron or a timer:

```sh
omp-mesh-relay api backups.create
```

Old files are not deleted for you, and they are on the same disk as the relay. Copy them elsewhere.

In a container, write the file into the volume and copy it out:

```sh
docker exec omp-mesh omp-mesh-relay backup /data/relay/mesh-backup.db
docker cp omp-mesh:/data/relay/mesh-backup.db .
```

## Restore

Stop the relay. Move the database out of the way, and **leave `revoked.json` where it is**: it keeps machines you removed after the backup from coming back. Then restore and start again:

```sh
mkdir ~/old-database && mv ~/.local/share/omp-mesh-relay/relay.db* ~/old-database/
omp-mesh-relay restore mesh-backup.db
```

```text
restored into <home>/.local/share/omp-mesh-relay; start the relay with `serve`
Sessions and service keys of the backup are void. A machine or person removed, suspended or lowered in role since it was made stays so only if the newer revoked.json is in this directory. If it was lost, do those again.
```

With the systemd service, everything is in `/var/lib/omp-mesh`, which only the user `omp-mesh` can read. With the backup in that folder too:

```sh
sudo systemctl stop omp-mesh-relay
sudo -u omp-mesh sh -c 'cd /var/lib/omp-mesh && mkdir old && mv relay.db* old/'
sudo -u omp-mesh omp-mesh-relay restore /var/lib/omp-mesh/mesh-backup.db --dir /var/lib/omp-mesh
sudo systemctl start omp-mesh-relay
```

Your machines reconnect by themselves. What was added after the backup is gone: a machine that joined since then has to join again. Messages that were under way are lost, since a backup has no text; their senders are told. Unused join codes, console sessions and service keys no longer work.

In a container, the image has no shell, so use another image to move the files:

```sh
docker stop omp-mesh
docker run --rm -v omp-mesh-data:/data alpine sh -c 'mkdir /data/relay/old && mv /data/relay/relay.db* /data/relay/old/'
docker run --rm -v omp-mesh-data:/data omp-mesh-relay restore /data/relay/mesh-backup.db
docker start omp-mesh
```

## Update the relay

**For encrypted messages between people, update the relay first.** Review direct and team grants: each already authorizes project messages. The feature is built in source, but the marketplace needs a separate plugin release. Once available, update both endpoints, `/restart` and use `/new` in the shared checkout. Already enrolled machines reconnect automatically. No operator switch or manual key exchange is needed.

1. Back up.
2. Keep the program you have, so that you can go back.
3. Build the new version: in your clone, `git pull`, then as in [Run a relay](./relay.md#build-it).
4. Stop the relay, replace the file, start it.

```sh
sudo cp /usr/local/bin/omp-mesh-relay /usr/local/bin/omp-mesh-relay.old
sudo systemctl stop omp-mesh-relay
sudo install -m 755 dist/omp-mesh-relay /usr/local/bin/
sudo systemctl start omp-mesh-relay
```

For a container, name the old image first with `docker tag omp-mesh-relay omp-mesh-relay:old`. Then build the image again, remove the container and run it again with the same volume.

The new relay updates the database by itself. An older relay then refuses it, so to go back, put the old program in place and [restore](#restore) the backup from step 1 with it. Afterwards, [update the plugin](./machines.md#update-the-plugin) on your machines.

## Move to another host

1. On the old host, back up and stop the relay.
2. Copy the backup to the new host, and the certificate files if you use your own.
3. Restore into an empty data directory, **before the relay runs there for the first time**: `omp-mesh-relay restore mesh-backup.db`. A relay that has started makes a key of its own, and `restore` then refuses.
4. Start the relay with the same `--public-url`.
5. Point the name, such as `mesh.example.org`, at the new host.

Your machines connect to it as before: it has the same key and the same name. Sign-in with GitHub has to be set up again.

With the systemd service, make its user and its unit as in [Run a relay](./relay.md#as-a-systemd-service), but do not start it yet. Make the folder yourself, since the service would only do so at its start:

```sh
sudo install -d -m 700 -o omp-mesh -g omp-mesh /var/lib/omp-mesh
sudo install -m 600 -o omp-mesh -g omp-mesh mesh-backup.db /var/lib/omp-mesh/
sudo -u omp-mesh omp-mesh-relay restore /var/lib/omp-mesh/mesh-backup.db --dir /var/lib/omp-mesh
sudo systemctl enable --now omp-mesh-relay
```

With a container, put the file into a new volume first:

```sh
docker run --rm -v omp-mesh-data:/data -v "$PWD":/in alpine sh -c \
  'mkdir -p /data/relay && cp /in/mesh-backup.db /data/relay/ && chown -R 65532:65532 /data/relay && chmod 700 /data/relay'
docker run --rm -v omp-mesh-data:/data omp-mesh-relay restore /data/relay/mesh-backup.db
```

> **Note:** A machine keeps the address that was in its join code. If the name or port changes, remove every machine with `revoke`, then join them again: the first with `invite`, the others with `/mesh connect`. A new name also makes every passkey useless: get into the console with `omp-mesh-relay console` and register new ones.

## Lose a machine

A lost or stolen machine can speak as you until you remove it. On the relay's machine:

```sh
omp-mesh-relay revoke alice laptop
```

```text
revoked alice's laptop
```

The relay closes its connection at once. Messages from your own machines that it took in the last day can come back to your other conversations. Encrypted messages from another person cannot move to a device they were not sealed for, or away from a specific conversation. Removal cannot erase what the machine already read.

Machines that joined with a code from it are removed too; `--keep-added` keeps them. `status` shows what is left. On the removed machine, if it runs, `/mesh` reads `removed`. This does not sign a browser out: if the machine was signed in to the console, end that sign-in under **My mesh**, and remove a passkey it held.

If you lost all your machines, remove each, then join a new one with `invite` as your first. If the lost machine held your certificate authority's key, make a new authority and certificate, and give the new authority to each machine.

## What to watch

- `GET /healthz` answers `ok` while the relay is up.
- The log, on standard output: `journalctl -u omp-mesh-relay` or `docker logs omp-mesh`. It has a line for each machine that joins, connects, leaves or is refused.
- `omp-mesh-relay status`: a machine you do not know, one marked `not vouched for`, and `open deliveries` that do not go away.
- `omp-mesh-relay audit`: the last 200 things done, and by whom.
- `omp-mesh-relay api health.get`: counts of machines and failed deliveries, database size and the latest file in `backups`.
- Your certificate's end date: `openssl x509 -in mesh.crt -noout -enddate`. The relay needs a restart after you renew it.
- The clocks. The relay refuses messages from a machine whose clock is more than a day off.
