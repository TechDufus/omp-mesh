# Protocol

Enough to write a client. The types and checks in [`packages/protocol/src`](../packages/protocol/src) are the source: `frames.ts` for every field, `sign.ts` for what is signed, `limits.ts` for the numbers. Why it is this way: [phase 1](phase-1.md).

## Transport

- WebSocket at `<relay url>/v1/connect`. `wss://`, or `ws://` on loopback.
- One JSON object per text message with its type in `t`, at most 64 KiB. Unknown fields are dropped. An unknown `t` or a bad field gives `error {code: "bad_frame"}`; the connection stays up after `hello` and closes before it.
- The client says `hi` within 5 seconds and its next frame within 30 seconds, or within ten minutes when `hi` named an open join code, since a person is being asked.
- Either side treats 45 seconds of silence as a lost connection. Send `status {state, branch?, issue?, typed_ago_s?}` every 15 seconds, and when something in it changes; the relay answers with `pong {}`, after everything it had to say about what you sent before.

## Signing

Ed25519. Keys, nonces and secrets are 32 bytes, signatures 64, all base64url without padding. A signature covers the UTF-8 bytes of a JSON array that starts with `"omp-mesh/1"` and the label:

| Label | Then, in this order |
|---|---|
| `challenge` | relay key, client nonce, relay nonce, owners |
| `enroll` | relay key, client nonce, relay nonce, code id, secret, device key, name |
| `catalog-get`, `leave` | relay key, client nonce, relay nonce, device id |
| `hello` | relay key, client nonce, relay nonce, device id, instance, agent key, projects, opened |
| `catalog` | relay key, payload |
| `device` | relay key, member, device key |
| `message` | relay key, id, kind, from, to, project, body, `reply_to` or `""`, hops, `sent_at` |

- **Agent key**, which names a conversation without telling the relay its session id: SHA-256 of `["omp-mesh/1", "agent", relay key, session id]` as JSON.
- **Vouching MAC**: HMAC-SHA-256 with the vouch secret over `["omp-mesh/1", "vouch", relay key, device key]` as JSON.

## Connecting

Every connection starts the same way. Check the signature of the `challenge` against the relay key you have before sending anything else.

```mermaid
sequenceDiagram
  participant C as Client
  participant R as Relay
  C->>R: hi {proto: 1, nonce, code?}
  R-->>C: challenge {relay_key, nonce, owners, sig}
  alt join a machine
    C->>R: enroll {code, secret, key, name, vouch?, sig}
    R-->>C: enrolled {device, member, name, others}
    R-->>C: catalog {payload, sig}
    R-->>C: close 1000
  else read the projects
    C->>R: catalog_get {device, sig}
    R-->>C: catalog, then close 1000
  else remove this machine
    C->>R: leave {device, sig}
    R-->>C: left, then close 1000
  else a conversation
    C->>R: hello {device, instance, agent_key, projects, opened, sig}
    R-->>C: welcome {address, member, joined, visiting, open, epoch}
    R-->>C: devices, catalog, presence, landed, waiting
  end
```

- A join code reads `ompm1:<id>:<secret>:<relay key>[:<device key>:<vouch secret>]@<url>`. The last two are there when a machine made it. Send the vouching MAC in `enroll`; never send the vouch secret.
- `owners` is filled only when `hi` named an open code.
- `name` in `enrolled` is the one the relay gave: a name that was ever used gets a number.
- `instance` is a new UUID per process. Two connections with the same `agent_key`: the older one is closed with 4009.
- `opened` says that a person opened this conversation now, as opposed to a reconnect.
- After connecting, settle every delivery listed in `welcome.open`.

## Messages

`send {envelope}` with `id` (UUID), `kind`, `from`, `to`, `project`, `body`, `reply_to?`, `hops`, `sent_at`, `sig`.

- `from` is your address from `welcome`. `project` must be the one in a `name@project` address. A conversation address is `member@device.number`.
- The answer is `accepted {id, state}` or `error {id, code}`. Without one, send the same envelope again: an id is stored once.
- Later changes come as `receipt {id, state, reason?}`. `query {ids}` asks for them.
- `held` means that nothing happens until the recipient's person types.

Receiving: `offer` → `take {delivery, attempt, run}` → `grant {envelope, age_s, may_run}` → `ack`. Every step repeats `delivery` and `attempt`. Check the signature, the sender's device key, the address and the project yourself, since a relay can lie.

| `ack` state | Meaning |
|---|---|
| `held` | It waits for the person, at the relay |
| `queued` | It is here and not yet in the conversation |
| `side_answered` | Answered automatically; the text has not entered the conversation. The grant stays open |
| `recorded` | It is in the conversation |
| `answered` | Finished by an automatic answer |
| `released` | Certainly not read; give it to another conversation |
| `refused` | With a `reason` |

`take_held {max_bytes}` asks for what waits, when a person typed. `waiting {count}` says how much there is.

## Devices of one person

`devices` lists them with their keys and the statements (`certs`) that other devices signed about them. Trust the devices you know and those they vouch for. When a listed device has a `vouch` for a code you made, check its MAC and answer `certify {about, sig}`.

`invite {}` gives `code {id, secret}` for a join code of your own.

## Errors and closing

| `error` code | Meaning |
|---|---|
| `too_large`, `frame_too_large` | The body is over 32 KiB; or it is not, but the `grant` that carries it would be over 64 KiB, because JSON escapes line breaks, quotes and control characters. `fitsFrame` computes it |
| `rate_limited` | Wait `retry_after_ms` |
| `too_many_open`, `question_open` | Too much under way; one `anyone@` question per project at a time |
| `id_conflict` | The id was used for something else |
| `not_found` | No such address, or one you may not know about |
| `forbidden`, `unauthorized` | Not yours to do; or a bad signature |
| `clock` | Your clock is more than a day off |
| `unsupported` | Another version: `proto` is the relay's |
| `removed`, `code_reused` | This device was removed; the second because its join code was used twice |

| Close | Meaning | Reconnect |
|---|---|---|
| 1000 | The exchange is finished | |
| 1012 | The relay restarts; `drain {retry_after_ms}` came before | after that time |
| 4000, 4001 | Bad frame, not authorized | no |
| 4003 | Removed | no |
| 4008 | You read too slowly | yes |
| 4009 | This conversation connected elsewhere | when a person types |
| 4010 | Another version | no |

## Limits

| | |
|---|---|
| Sends | 120 a minute per conversation, 300 per member |
| Under way per member | 500 messages, 8 MiB |
| `anyone@` questions without an answer | 1 per project and conversation, 3 per conversation |
| Machines per member; unused codes | 16; 10 |
| Failed joins from one address | 10 a minute |
| Lifetime of a message; right to answer its sender | 24 hours each |
| Automatic runs, hops, age | [phase 1](phase-1.md#limits-d19) |
