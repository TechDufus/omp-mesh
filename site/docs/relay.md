# Run a relay

How to build the relay, start it with TLS, keep it running, and make its first project and owner.

## Build it

There is no published relay binary or image. To build from the default branch, use [Bun](https://bun.sh) 1.4.4 or later on Linux:

```sh
git clone https://github.com/TechDufus/omp-mesh
cd omp-mesh
bun install
bun run build:relay
```

### Build from a release tag

To build from a specific public source release instead of the moving default branch, clone its tag. For example:

```sh
git clone --branch v0.3.3 https://github.com/TechDufus/omp-mesh omp-mesh-v0.3.3
cd omp-mesh-v0.3.3
git rev-parse HEAD
bun install --frozen-lockfile
bun run build:relay
```

Record the commit printed by `git rev-parse HEAD` along with the tag so you know which source produced your binary. The frozen install uses that checkout's lockfile without updating it.

Both builds produce one file, `dist/omp-mesh-relay`. It runs without Bun. Build it on the kind of machine it is to run on, then put it on your `PATH`:

```sh
sudo install -m 755 dist/omp-mesh-relay /usr/local/bin/
omp-mesh-relay --version
```

`omp-mesh-relay --version` prints the relay's own version. A relay built from `v0.3.3` reports `0.1.0` by design: `v0.3.3` identifies the source release and plugin version `0.3.3`, not the relay version. Use the tag and commit you recorded to identify the source you built from.

> **Note:** If the relay is to run on another machine, build it with Bun from [bun.sh](https://bun.sh), not with one from your distribution's packages. Arch's Bun, for example, needs libraries of that system, and so does every program it builds. The [container](#in-a-container) is built with the right one.

## Start it

```sh
omp-mesh-relay serve --host 127.0.0.1 --port 7440
```

```text
2026-12-25T05:38:26.268Z serving ws://127.0.0.1:7440
```

`--host` and `--port` have no default. Without TLS, and without `--behind-proxy`, the relay only listens on the machine itself, and refuses anything else:

```text
refusing to listen on 0.0.0.0 without TLS; give --tls-cert and --tls-key, or --behind-proxy when a proxy ends TLS
```

Other machines must reach it over `wss://`. You have two ways: give it a certificate, or put a proxy in front. Either way, set `--public-url` to the address machines and browsers use. Join codes then carry it.

The relay keeps its database, its key and the list of removed machines in `--dir`, else the folder in `OMP_MESH_RELAY_DIR`, else `~/.local/share/omp-mesh-relay`. All other commands must be run on the same machine, by the same user, with the same folder. All options are under [omp-mesh-relay commands](./relay-cli.md#serve).

## TLS with your own certificate

```sh
omp-mesh-relay serve --host 0.0.0.0 --port 7440 \
  --tls-cert mesh.crt --tls-key mesh.key \
  --public-url https://mesh.example.org:7440
```

With a certificate from a public authority, the machines need nothing more. With your own authority, set `NODE_EXTRA_CA_CERTS` to the authority's certificate on each machine before omp starts. The [Quickstart](./quickstart.md) shows how to make both with `openssl`.

The relay reads the two files only when it starts. After you renew a certificate, restart it.

## TLS with a proxy

The proxy ends TLS and forwards to the relay on the same machine. Start the relay with `--behind-proxy`:

```sh
omp-mesh-relay serve --host 127.0.0.1 --port 7440 --behind-proxy \
  --public-url https://mesh.example.org
```

> **Note:** Never put a proxy in front of a relay started without `--behind-proxy`. The relay would take whatever the proxy forwards for its own machine's requests, and ask nobody for a passkey.

The proxy has three jobs: pass the public `Host` header on, add the address it saw to `X-Forwarded-For`, and forward WebSockets. With `--behind-proxy` and an https `--public-url`, the relay refuses a request that lacks the first two, answers `421`, and logs why:

```text
2026-12-25T05:33:37.901Z refused a request: the proxy sent Host "127.0.0.1:7440", not mesh.example.org; it must pass the public Host on
```

Only `/healthz` is exempt.

### Caddy

Caddy passes both headers and forwards WebSockets by itself:

```text
mesh.example.org {
	reverse_proxy 127.0.0.1:7440
}
```

For a public name that reaches the machine on ports 80 and 443, Caddy gets a certificate on its own. With files of your own, add `tls /path/to/mesh.crt /path/to/mesh.key` inside the braces.

### nginx

nginx has to be told all three:

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
    listen 443 ssl;
    server_name mesh.example.org;
    ssl_certificate /etc/ssl/mesh/mesh.crt;
    ssl_certificate_key /etc/ssl/mesh/mesh.key;

    location / {
        proxy_pass http://127.0.0.1:7440;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 75s;
    }
}
```

## As a systemd service

Make a user for the relay:

```sh
sudo useradd --system --shell /usr/sbin/nologin omp-mesh
```

Write `/etc/systemd/system/omp-mesh-relay.service`. This one is for a relay behind a proxy; with your own certificate, change the `serve` options and make the files readable for `omp-mesh`.

```ini
[Unit]
Description=omp-mesh relay
After=network-online.target
Wants=network-online.target

[Service]
User=omp-mesh
StateDirectory=omp-mesh
ExecStart=/usr/local/bin/omp-mesh-relay serve --host 127.0.0.1 --port 7440 --behind-proxy --public-url https://mesh.example.org --dir /var/lib/omp-mesh
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now omp-mesh-relay
journalctl -u omp-mesh-relay
```

The log shows the `serving` line. Run every other command as that user with the same folder:

```sh
sudo -u omp-mesh omp-mesh-relay status --dir /var/lib/omp-mesh
```

## In a container

The `Dockerfile` in the repository builds an image that holds the relay and nothing else, not even a shell.

```sh
docker build -t omp-mesh-relay .
docker run -d --name omp-mesh --restart unless-stopped \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -v omp-mesh-data:/data -p 127.0.0.1:7440:7440 omp-mesh-relay \
  serve --host 0.0.0.0 --port 7440 --behind-proxy --public-url https://mesh.example.org
```

This publishes the port on the host's loopback address, for a proxy on the host. `docker logs omp-mesh` shows the `serving` line.

The image runs as user 65532, writes only to `/data`, and stops cleanly on SIGTERM. It keeps the relay's files in `/data/relay`, and the other commands find the running relay without `--dir`:

```sh
docker exec omp-mesh omp-mesh-relay status
```

Mount a volume at `/data`, as above, and leave the relay's own folder below it at `/data/relay`: the relay must own that folder, and the top of a volume often belongs to root. The image has no health check of its own; ask `GET /healthz` from outside.

## The first project and the first person

```sh
omp-mesh-relay project add web-app git@github.com:acme/web-app.git
omp-mesh-relay member add alice --project web-app
omp-mesh-relay invite --member alice
```

```text
web-app: github.com/acme/web-app (listed only to those on it; `project show` lists it to everyone)
alice is on web-app
ompm1:…@wss://mesh.example.org
```

The last line, shortened here, is the join code for your first machine. It works once, for ten minutes. Go on with [Connect your machines](./machines.md).

Without `--public-url`, a relay behind a proxy or on a network address does not know where machines reach it. Name it: `invite --member alice --url wss://mesh.example.org`.

## The first owner

The relay has a web console. You do not need it to send messages.

```sh
omp-mesh-relay console alice
```

```text
Opens the console as alice. It works once, within a minute.
https://mesh.example.org/#link=…
```

On a relay with no owner yet, this makes `alice` the first. Open the link and press **Sign in**. Owners and admins also need a passkey on every relay that others can reach: register one under **My mesh** in the console you just opened. A passkey needs the relay to have a `--public-url` with a name in it. With a certificate authority of your own, your browser has to trust it too. See [The console](./console.md).

## Check that it is up

`GET /healthz` answers `ok`:

```sh
curl https://mesh.example.org/healthz
```

Give the port if the public URL has one, and `--cacert <file>` with a certificate authority of your own. If other machines get no answer, let the port through the firewall.

On the relay's machine, `status` shows members, their machines, who is online, projects and messages under way:

```text
members:
  alice (owner)  projects: web-app  devices: desk (online: alice@desk.1), laptop (online: alice@laptop.1)
projects:
  web-app (hidden)  github.com/acme/web-app
teams:
open deliveries: 0
```

The relay logs a line when a machine joins, connects, leaves or is refused, and never the text of a message. Then see [Back up, update, move](./operate.md).
