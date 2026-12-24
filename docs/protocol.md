# Protocol

Enough to write a client. The checks in [`packages/protocol/src`](../packages/protocol/src) are the source: `frames.ts` for every field, `sign.ts` for what is signed, `limits.ts` for the numbers. A test holds the tables here to `frames.ts`. Why it is this way: [phase 1](phase-1.md).

## Transport

- WebSocket at `<relay url>/v1/connect`. `wss://`, or `ws://` on loopback.
- One JSON object per text message, with its type in `t`, at most 64 KiB of JSON. Unknown fields are dropped.
- The upgrade is answered with 421 by a relay behind a proxy that does not pass the public `Host` and `X-Forwarded-For` on; the answer says which is wrong.
- The upgrade is answered with 429 while too many connections have not yet said who they are: 512 from one address, 4096 in all. Try again after a pause.
- Send `hi` within 5 seconds and the next frame within 30, or within ten minutes when `hi` named an open join code, since a person is being asked.
- In a conversation, send `status` every 15 seconds and when something in it changes. The answer is `pong`, after everything the relay had to say about what you sent before.
- The relay drops a connection it has heard nothing from for 60 seconds, WebSocket pongs included. Treat 45 seconds without anything from the relay as a lost connection.

## Signing

Ed25519. Keys, nonces and secrets are 32 bytes, signatures 64, all base64url without padding. A signature covers the UTF-8 bytes of a JSON array that starts with `"omp-mesh/1"` and the label:

| Label | Then, in this order |
|---|---|
| `challenge` | relay key, client nonce, relay nonce, owners, member or `""` |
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
  R-->>C: challenge
  alt join a machine
    C->>R: enroll
    R-->>C: enrolled, catalog, close 1000
  else read the projects
    C->>R: catalog_get
    R-->>C: catalog, close 1000
  else remove this machine
    C->>R: leave
    R-->>C: left, close 1000
  else a conversation
    C->>R: hello
    R-->>C: welcome, devices, catalog, presence, landed, waiting
  end
```

- A join code reads `ompm1:<id>:<secret>:<relay key>[:<device key>:<vouch secret>]@<url>`. The last two are there when a machine made it. Send the vouching MAC in `enroll`; never send the vouch secret.
- A `hi` naming a code that is unknown, expired or of a removed member gets `error` `unauthorized` and close 4001 instead of a challenge. `owners` and `member` are filled only for a code that can still be used: ask the person to join as `member`.
- `enrolled.name` is the name the relay gave: one that was ever used gets a number.
- A device that joins while its person has other active devices waits for one of them to `certify` it. Until then `welcome.vouched` is false: no `offer`, `presence`, `landed` or `waiting`, `take_held` gives nothing, `send` and `invite` give `unvouched`, and nobody else sees it. A device that joined with a code another one made is certified as soon as that one is connected. When it happens, or when no other device is left, a new `welcome` says so and the rest follows, without reconnecting. `certify` by a device that is itself waiting counts once it is vouched for.
- `instance` is a new UUID per process. When a second process connects with the same `agent_key`, the older one is closed with 4009.
- `opened` says that a person opened this conversation now, as opposed to a reconnect.
- After connecting, settle every delivery listed in `welcome.open`.

## Frames

A field with `?` may be left out or be `null`.

### Client to relay

| Frame | Fields | Answer |
|---|---|---|
| `hi` | `proto`, `nonce`, `code?` | `challenge` |
| `enroll` | `code`, `secret`, `key`, `name`, `vouch?`, `sig` | `enrolled`, `catalog` |
| `catalog_get` | `device`, `sig` | `catalog` |
| `leave` | `device`, `sig` | `left` |
| `hello` | `device`, `instance`, `agent_key`, `projects`, `opened`, `sig` | `welcome` and what follows it |
| `send` | `envelope`, `auto?` | `accepted` or `error`, both with the envelope's `id`. `auto`: written without the person having typed since the message it answers arrived |
| `query` | `ids` | a `receipt` for each, up to 100; `unknown` for what you did not send |
| `take` | `delivery`, `attempt`, `run` | `grant`, or `gone`. `run`: you would start a model run for it; over the limits it is held instead |
| `take_held` | `max_bytes` | a `grant` for each message that waits, with no `offer` before it, up to 64 KiB of bodies; nothing when nothing waits |
| `ack` | `delivery`, `attempt`, `state`, `reason?` | none; one that no longer applies is ignored |
| `status` | `state`, `branch?`, `issue?`, `typed_ago_s?`, `private?` | `pong`. `private`: the conversation is held because it read something private; nothing of it is counted |
| `usage` | `instance`, `seq`, `age_s`, `projects`, `omp?`, `plugin?`, `system?`, `prompts`, `runs`, `run_s`, `started`, `joined`, `secrets`, `gated`, `tools`, `agents`, `models` | `usage_ok`; see [numbers](#numbers) |
| `projects` | `names` | `welcome` and `presence`, for the projects this conversation now serves |
| `invite` | none | `code`, a join code of your own |
| `certify` | `about`, `sig` | none. `about` is the public key of another device of yours, `sig` your `device` statement about it |
| `retire` | none | close 1000; the conversation has ended, so its mail may go to another |
| `bye` | none | close 1000 |

### Relay to client

| Frame | Fields | When |
|---|---|---|
| `challenge` | `relay_key`, `nonce`, `owners`, `member?`, `sig` | after `hi` |
| `enrolled` | `device`, `member`, `name`, `others` | joined; `others` counts your other devices |
| `left` | none | this device was removed at its own request |
| `catalog` | `payload`, `sig` | the projects, as JSON in `payload`; sent again when they change |
| `welcome` | `address`, `member`, `joined`, `visiting`, `open`, `epoch`, `vouched`, `usage?` | on connecting, when your projects change, when this device is vouched for and when `usage` changes. A new `epoch`: the relay was restored from a backup |
| `usage_ok` | `instance`, `seq` | the batch is counted, or was before; forget it |
| `devices` | `devices` | on connecting and when your devices change |
| `presence` | `project`, `peers` | who is on a project and there now, at most once a second |
| `accepted` | `id`, `state` | the message is stored |
| `error` | `id?`, `code`, `retry_after_ms?`, `proto?` | see [errors](#errors) |
| `receipt` | `id`, `state`, `reason?` | a message you sent changed, or you asked |
| `offer` | `delivery`, `attempt`, `kind`, `sender`, `to`, `reply_to?`, `hops`, `age_s` | a message you may take within 10 seconds |
| `grant` | `delivery`, `attempt`, `envelope`, `age_s`, `may_run` | the message is yours. `may_run` repeats `take.run`, and is false after `take_held` |
| `gone` | `delivery` | the offer is no longer yours |
| `waiting` | `count` | how many held messages a prompt in this conversation would bring in |
| `landed` | `items` | messages to you in the last day and which of your conversations took them |
| `code` | `id`, `secret` | answers `invite` |
| `drain` | `retry_after_ms` | the relay is about to restart |
| `pong` | none | answers `status` |

### Inside them

| Shape | Fields | Where |
|---|---|---|
| `signed` | `id`, `kind`, `from`, `to`, `project`, `body`, `reply_to?`, `hops`, `sent_at`, `sig` | `send.envelope` |
| `envelope` | `id`, `kind`, `from`, `to`, `project`, `body`, `reply_to?`, `hops`, `sent_at`, `sig`, `sender`, `accepted_at`, `expires_at` | `grant.envelope` |
| `sender` | `member`, `address`, `device`, `project`, `on_project` | stamped by the relay; `device` is the id to look up in `devices` |
| `open` | `delivery`, `attempt` | `welcome.open` |
| `device` | `id`, `name`, `key`, `certs`, `vouch?` | `devices.devices` |
| `cert` | `by`, `sig` | `certs`: the key that signed a `device` statement, and the signature |
| `vouch` | `code`, `mac` | `vouch`: the join code and the vouching MAC, until that code's maker has checked it |
| `peer` | `member`, `conversations` | `presence.peers` |
| `conversation` | `address`, `state`, `branch?`, `issue?`, `typed_ago_s?` | `conversations` |
| `issue` | `repo`, `number` | `issue` |
| `item` | `delivery`, `from`, `by`, `sent_ago_s`, `outcome` | `landed.items` |
| `catalog` | `version`, `projects` | the JSON in `catalog.payload` |
| `project` | `name`, `remotes` | the catalog's `projects` |
| `tool` | `kind`, `n` | `usage.tools`: calls of one kind of tool |
| `agent` | `kind`, `n` | `usage.agents`: subagents of one kind |
| `model` | `model`, `caused`, `calls`, `input`, `output`, `cache_read`, `cache_write`, `cost_microusd`, `unpriced` | `usage.models` |

- Names are 1 to 24 of `a-z`, `0-9` and `-`, not starting or ending with `-`. Member and device names are not `anyone`, `all`, `peers`, `parent`, `main` or `me`.
- Addresses are `member@project`, `anyone@project`, or `member@device.number` for one conversation.
- Ids are lowercase UUIDs. `sent_at`, `accepted_at` and `expires_at` are milliseconds since 1970; fields ending in `_s` are seconds. A repository is written `host/owner/name`.

### Values

| Name | Values |
|---|---|
| `kind` | `message`, `progress` |
| `agent state` | `idle`, `busy` |
| `conversation state` | `idle`, `busy`, `away` |
| `delivery state` | `pending`, `offered`, `held`, `granted`, `unsure`, `recorded`, `answered`, `refused`, `expired`, `unconfirmed`, `unknown` |
| `ack state` | `held`, `recorded`, `answered`, `side_answered`, `released`, `queued`, `refused` |
| `reason` | `not_member`, `untrusted`, `own_devices_only`, `held_conversation`, `limit`, `waiting`, `restored`, `revoked`, `unsupported` |
| `outcome` | `read`, `answered`, `refused`, `unknown` |
| `usage mode` | `people`, `groups` |
| `tool kind` | `read`, `search`, `edit`, `shell`, `eval`, `task`, `web`, `code`, `forge`, `session`, `memory`, `mcp`, `other` |
| `agent kind` | `task`, `sonic`, `scout`, `reviewer`, `security-reviewer`, `other` |
| `system` | `linux`, `darwin`, `windows`, `other` |

## Numbers

The relay wants them when `welcome.usage` is set: `people` keeps them per person, `groups` only as sums of groups. Never send text: a tool is one of `tool kind` (`toolKind` in `usage.ts`), a subagent one of `agent kind`, a model `provider/model` as omp's public catalog names it, else `other`. Say before the first batch what is recorded. While a conversation is `private`, count nothing.

- A batch adds up what one process counted for one set of `projects` within one clock hour at most. `age_s` is the time since the first thing in it; the relay says from that which day it was.
- Each process numbers its batches from 1 under its own `instance`, has one unconfirmed at a time, and sends it again unchanged, but for `age_s`, until `usage_ok` names it. Keep it in a file meanwhile.
- Any later process on the same machine sends what was left. The relay knows an `instance` by the device that first used it, in `hello` or here; from another device it gets `error` `forbidden` with the `instance` as `id`: drop it.
- A batch already counted, or older than 30 days, is answered with `usage_ok` and not counted.
- A device that is not vouched for gets no `usage` in `welcome`; a batch from it gets `error` `unvouched` with the `instance` as `id`. Keep it for later.

## Messages

- `from` is your address from `welcome`. `project` must be the one in a `name@project` address.
- A conversation address takes a message from whoever shares a project with that person. Without one, only the answer to an `anyone@` question that conversation asked you, with its id in `reply_to`, while it is unanswered and you are still on the project it asked.
- Without an answer to `send`, send the same envelope again: an id is stored once.
- `held` means that nothing happens until the recipient's person types. Between one person's own machines, what was held for a rate (`limit`) is offered again by itself once there is room, at the soonest a minute after it was held; its sender is not told of a further `held` for that reason.
- Receiving is `offer`, `take`, `grant`, `ack`; every step repeats `delivery` and `attempt`. Check the signature, the sender's device key, the address and the project yourself, since a relay can lie.

| `ack.state` | Meaning |
|---|---|
| `held` | It waits at the relay, for the person or for room in a rate. After a `grant`: forget your copy, it comes back with `take_held` or a new `offer` |
| `queued` | It is here and not yet in the conversation |
| `side_answered` | Answered automatically; the text has not entered the conversation. The grant stays open |
| `recorded` | It is in the conversation |
| `answered` | Finished by an automatic answer |
| `released` | Certainly not read; give it to another conversation |
| `refused` | With a `reason` |

A device trusts the devices it knows and those they vouch for. When a listed device has a `vouch` for a code you made, check its MAC and answer with `certify`.

## Errors

A frame that cannot be read (not JSON, an unknown `t`, a missing or bad field) or does not belong where it comes:

- **Before `hello`** it gets `error` `bad_frame`, and the connection closes with 4000.
- **After `hello`** it gets `error` and is ignored; the connection stays. For a `send` whose `envelope.id` can be read the error carries that `id`, and the code is `too_large` for a body over 32 KiB, `unsupported` for a `kind` the relay does not know, else `bad_frame`.
- A message of more than 64 KiB closes with 1009 and no `error`, at any time. A binary message closes with 4000.

A refused `hi`, `enroll`, `catalog_get`, `leave` or `hello` closes after the `error`. In a conversation an `error` leaves the connection open, except `unavailable`, `removed`, `code_reused` and `suspended`.

| Code | Meaning |
|---|---|
| `bad_frame` | A frame as above, or a `send` whose address and `project` do not agree |
| `unauthorized` | A bad signature, an unknown device, or a join code that cannot be used |
| `forbidden` | Not yours to do: another `from`, `certify` of a key that is not yours, a 17th device |
| `not_found` | No such address, or one you may not know about |
| `too_large` | The body is over 32 KiB |
| `frame_too_large` | The body is not, but the `grant` that carries it would be over 64 KiB, because JSON escapes line breaks, quotes and control characters. `fitsFrame` computes it |
| `id_conflict` | The message id was used for something else; or the key in `enroll` is already joined |
| `rate_limited` | Wait `retry_after_ms` |
| `too_many_open` | Too much of your mail is still under way |
| `question_open` | An `anyone@` question of yours is still unanswered |
| `clock` | Your clock is more than a day off |
| `unavailable` | The relay failed, or you are here as a member of a GitHub organization that could not be asked for 7 days; the connection closes with 1011 |
| `unsupported` | Another protocol version (`proto` is the relay's), or an unknown `kind` |
| `removed` | This device was removed |
| `code_reused` | It was removed because its join code was used twice |
| `unvouched` | No device of yours has vouched for this one yet |
| `suspended` | You are suspended: by an admin, because you left the organization, or because your invitation ended. The connection closes with 4011 and your devices stay known |

## Closing

| Close | Meaning | Connect again |
|---|---|---|
| `1000` | Finished | when there is something to do |
| `1009` | You sent more than 64 KiB | yes, without that message |
| `1011` | The relay failed on a frame | yes, after a pause |
| `1012` | The relay restarts | after `drain.retry_after_ms` |
| `4000` | A bad frame before `hello`, a binary message, or too long without the next frame | yes, after a pause, once what you send is right |
| `4001` | Not authorized; the `error` says why | only once that is put right |
| `4003` | This device was removed | no |
| `4008` | You read too slowly | yes |
| `4009` | This conversation connected from another process | when a person types |
| `4010` | Another protocol version | no |
| `4011` | You are suspended; the `error` says so | yes, with a growing pause |

## Limits

| | |
|---|---|
| Sends | 120 a minute per conversation, 300 per member |
| Under way per member | 500 messages, 8 MiB |
| `anyone@` questions without an answer | 1 per project and conversation, 3 per conversation |
| Devices per member; unused join codes | 16; 10 |
| Failed joins from one address | 10 a minute |
| Lifetime of a message | 24 hours |
| Automatic runs, hops, age | [phase 1](phase-1.md#limits-d19) |
