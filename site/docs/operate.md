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

The one file holds members, machines, projects, the relay's key and what was removed. It holds no message text, no console sessions and no join codes. `backup` does not overwrite a file that exists.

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

With the systemd service, the database is in `/var/lib/omp-mesh`. Move it from there, and run `restore` as `sudo -u omp-mesh` with `--dir /var/lib/omp-mesh`.

Your machines reconnect by themselves. Messages that were under way are lost, since a backup has no text; their senders are told. Unused join codes, console sessions and service keys no longer work.

In a container, the image has no shell, so use another image to move the files:

```sh
docker stop omp-mesh
docker run --rm -v omp-mesh-data:/data alpine sh -c 'mkdir /data/relay/old && mv /data/relay/relay.db* /data/relay/old/'
docker run --rm -v omp-mesh-data:/data omp-mesh-relay restore /data/relay/mesh-backup.db
docker start omp-mesh
```

## Update the relay

1. Back up.
2. Build the new version, as in [Run a relay](./relay.md#build-it).
3. Stop the relay, replace the file, start it.

```sh
sudo systemctl stop omp-mesh-relay
sudo install -m 755 dist/omp-mesh-relay /usr/local/bin/
sudo systemctl start omp-mesh-relay
```

For a container, build the image again, remove the container and run it again with the same volume.

The new relay updates the database by itself. An older relay then refuses it, so to go back, restore the backup from step 1 with the old file. Afterwards, [update the plugin](./machines.md#update-the-plugin) on your machines.

## Move to another host

1. On the old host, back up and stop the relay.
2. Copy the backup to the new host, and the certificate files if you use your own.
3. Restore into an empty data directory: `omp-mesh-relay restore mesh-backup.db`.
4. Start the relay with the same `--public-url`.
5. Point the name, such as `mesh.example.org`, at the new host.

Your machines connect to it as before: it has the same key and the same name.

With a container, put the file into a new volume first:

```sh
docker run --rm -v omp-mesh-data:/data -v "$PWD":/in alpine sh -c \
  'mkdir -p /data/relay && cp /in/mesh-backup.db /data/relay/ && chown -R 65532:65532 /data/relay && chmod 700 /data/relay'
docker run --rm -v omp-mesh-data:/data omp-mesh-relay restore /data/relay/mesh-backup.db
```

> **Note:** A machine keeps the address that was in its join code. If the name or port changes, remove every machine with `revoke`, then join them again: the first with `invite`, the others with `/mesh connect`.

## Lose a machine

A lost or stolen machine can speak as you until you remove it. On the relay's machine:

```sh
omp-mesh-relay revoke alice laptop
```

```text
revoked alice's laptop
```

The relay closes its connection at once, and the messages it took in the last day come back to your other conversations. Machines that joined with a code from it are removed too; `--keep-added` keeps them. `status` shows what is left. On the removed machine, if it runs, `/mesh` reads `removed`.

If you lost all your machines, remove each, then join a new one with `invite` as your first. If the lost machine held your certificate authority's key, make a new authority and certificate, and give the new authority to each machine.

## What to watch

- `GET /healthz` answers `ok` while the relay is up.
- The log, on standard output: `journalctl -u omp-mesh-relay` or `docker logs omp-mesh`. It has a line for each machine that joins, connects, leaves or is refused.
- `omp-mesh-relay status`: a machine you do not know, one marked `not vouched for`, and `open deliveries` that do not go away.
- `omp-mesh-relay audit`: the last 200 things done, and by whom.
- `omp-mesh-relay api health.get`: counts of machines and failed deliveries, database size and the latest file in `backups`.
- Your certificate's end date: `openssl x509 -in mesh.crt -noout -enddate`. The relay needs a restart after you renew it.
- The clocks. The relay refuses messages from a machine whose clock is more than a day off.
