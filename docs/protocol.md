# Protocol

Enough to write a client. The checks in [`packages/protocol/src`](../packages/protocol/src) are the source: `frames.ts` for every field, `sign.ts` for what is signed, `limits.ts` for the numbers. A test holds the tables here to `frames.ts`. Why it is this way: [phase 1](phase-1.md).

## Transport

- WebSocket at `<relay url>/v1/connect`. `wss://`, or `ws://` on loopback.
- One JSON object per text message, with its type in `t`, at most 64 KiB of JSON. Unknown fields are dropped.
- A message's `body` is well-formed Unicode. The relay refuses one with half of a surrogate pair as `bad_frame`, so make text well-formed (`toWellFormed()`) before you sign it: cutting a string by characters makes such halves.
- The upgrade is answered with 421 by a relay behind a proxy that does not pass the public `Host` and `X-Forwarded-For` on; the answer says which is wrong.
- The upgrade is answered with 429 while too many connections have not yet said who they are: 512 from one address, 4096 in all. Try again after a pause.
- Send `hi` within 5 seconds and the next frame within 30, or within ten minutes when `hi` named an open join code, since a person is being asked.
- In a conversation, send `status` every 15 seconds and when something in it changes. The answer is `pong`, after everything the relay had to say about what you sent before.
- The relay drops a connection it has heard nothing from for 60 seconds, WebSocket pongs included. Treat 45 seconds without anything from the relay as a lost connection.

## Signing

Ed25519. Signing public keys, challenge nonces and secrets are 32 bytes, signatures 64, all base64url without padding. A signature covers the UTF-8 bytes of a JSON array that starts with `"omp-mesh/1"` and the label:

| Label | Then, in this order | Signed with |
|---|---|---|
| `challenge` | relay key, client nonce, relay nonce, owners, member or `""` | the relay's key |
| `enroll` | relay key, client nonce, relay nonce, code id, secret, device key, name | the key that is joining |
| `catalog-get`, `leave` | relay key, client nonce, relay nonce, device id | the device's key |
| `hello` | relay key, client nonce, relay nonce, device id, instance, agent key, projects, opened | the device's key |
| `catalog` | relay key, payload | the relay's key |
| `device` | relay key, member, device key | the key of the device that vouches |
| `mail-device` | relay key, member, device id, device name, signing public key, encryption public key | the device's own signing key |
| `message` | relay key, id, kind, from, to, project, body, `reply_to` or `""`, hops, `sent_at` | the sending device's key |

The array is written as `JSON.stringify` writes it: no spaces; `owners` and `projects` are arrays inside it, in the order of the frame; `hops` and `sent_at` are numbers and `opened` is `true` or `false`; in a string only `"`, `\` and the characters below U+0020 are escaped (`\b`, `\t`, `\n`, `\f`, `\r`, any other as `\u00xx`), everything else stands as it is.

- **Agent key**, which names a conversation without telling the relay its session id: the SHA-256 of `["omp-mesh/1", "agent", relay key, session id]` as JSON, base64url without padding.
- **Vouching MAC**: HMAC-SHA-256 over `["omp-mesh/1", "vouch", relay key, device key]` as JSON. Its key is the 32 bytes the vouch secret decodes to, not the secret's text, and the MAC is base64url without padding.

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
    R-->>C: welcome, devices, catalog, mail_directory (if supported), presence, landed, waiting
  end
```

- A join code reads `ompm1:<id>:<secret>:<relay key>[:<device key>:<vouch secret>]@<url>`. The last two are there when a machine made it. Send the vouching MAC in `enroll`; never send the vouch secret.
- A `hi` naming a code that is unknown, expired or of a removed member gets `error` `unauthorized` and close 4001 instead of a challenge. `owners` and `member` are filled only for a code that can still be used: ask the person to join as `member`.
- A code works once. When `enrolled` does not arrive, connect again and send `enroll` with **the same** device key while the code is alive: you get the same device. `enroll` with a used code and another key, within the code's 10 minutes, removes the device that joined with it, since one of the two is somebody else: both get `code_reused` and close 4003.
- `enrolled.name` is the name the relay gave: one that was ever used gets a number.
- A device that joins while its person has other active devices waits for one of them to `certify` it. Until then `welcome.vouched` is false: no `offer`, `presence`, `landed` or `waiting`, `take_held` gives nothing, `send` and `invite` give `unvouched`, and nobody else sees it. A device that joined with a code another one made is certified as soon as that one is connected. When it happens, or when no other device is left, a new `welcome` says so and the rest follows, without reconnecting. `certify` by a device that is itself waiting counts once it is vouched for.
- `instance` is a new UUID per process. When a second process connects with the same `agent_key`, the older one is closed with 4009.
- `opened` says that a person opened this conversation now, as opposed to a reconnect.
- After connecting, reconcile `welcome.open` with the local journal. A live sealed grant belongs only to the conversation and `instance` that took it. Another process on the same device can settle an `unsure` delivery after disconnection, not take over a live grant.

## Frames

A field with `?` may be left out or be `null`.

### Client to relay

| Frame | Fields | Answer |
|---|---|---|
| `hi` | `proto`, `nonce`, `code?` | `challenge` |
| `enroll` | `code`, `secret`, `key`, `name`, `vouch?`, `sig` | `enrolled`, `catalog` |
| `catalog_get` | `device`, `sig` | `catalog` |
| `leave` | `device`, `sig` | `left` |
| `hello` | `device`, `instance`, `agent_key`, `projects`, `opened`, `sig`, `mail?`, `mail_projects?`, `inbox?` | `welcome` and what follows it |
| `inbox` | `offset`, `request` | one [inbox](#inbox) page |
| `preview` | `delivery`, `request` | `preview` for the person only, or `decision` |
| `decide` | `delivery`, `action`, `request` | `decision` on this message |
| `revoke` | `member`, `project`, `request` | `decision` on withdrawing a shared allowance |
| `policy` | `own`, `others`, `request` | `decision` on replacing both settings of this device |
| `send` | `envelope`, `auto?` | `accepted` or `error`, both with the envelope's `id`. `auto`: written without the person having typed since the message it answers arrived |
| `query` | `ids` | a `receipt` for each, up to 100; `unknown` for what you did not send |
| `take` | `delivery`, `attempt`, `run` | `grant`, or `gone`. `run`: you would start a model run for it; over the limits it is held instead |
| `take_held` | `max_bytes` | a `grant` for each message a prompt here [brings in](#what-a-prompt-brings-in); nothing when there is none |
| `ack` | `delivery`, `attempt`, `state`, `reason?` | none; one that no longer applies is ignored |
| `status` | `state`, `branch?`, `issue?`, `typed_ago_s?`, `private?`, `work?` | `pong`. `private`: the conversation is held because it read something private; nothing of it is counted. `work`: what it works on, whole in every `status`; without it nothing |
| `usage` | `instance`, `seq`, `age_s`, `projects`, `omp?`, `plugin?`, `system?`, `prompts`, `runs`, `run_s`, `started`, `joined`, `secrets`, `gated`, `tools`, `agents`, `models` | `usage_ok`; see [numbers](#numbers) |
| `projects` | `names`, `mail_projects?` | `welcome`, eligible mail directories and `presence`, for the projects this conversation now serves |
| `invite` | none | `code`, a join code of your own |
| `certify` | `about`, `sig` | none. `about` is the public key of another device of yours, `sig` your `device` statement about it |
| `retire` | none | close 1000; the conversation has ended for good, so mail from your own machines may go to another conversation of yours on the project |
| `bye` | none | close 1000; the connection is given up without a grace period, so its mail may [go on](#what-a-prompt-brings-in) at once |

### Relay to client

| Frame | Fields | When |
|---|---|---|
| `challenge` | `relay_key`, `nonce`, `owners`, `member?`, `sig` | after `hi` |
| `enrolled` | `device`, `member`, `name`, `others` | joined; `others` counts your other devices |
| `left` | none | this device was removed at its own request |
| `catalog` | `payload`, `sig` | the projects, as JSON in `payload`; sent again when they change |
| `welcome` | `address`, `member`, `joined`, `visiting`, `open`, `epoch`, `vouched`, `usage?`, `relay_update?`, `inbox?` | on connecting, when your projects change, when this device is vouched for, when `usage` changes and (for owners) when the relay learns of a newer release. A new `epoch`: the relay was restored from a backup |
| `inbox` | `request?`, `count`, `items`, `allowances`, `more_allowances`, `own`, `others` | page on request; otherwise a summary on connecting and on changes |
| `preview` | `request`, `envelope` | the requested message, not a grant |
| `decision` | `request`, `result` | answer to a change or an unsuccessful inbox request |
| `usage_ok` | `instance`, `seq` | the batch is counted, or was before; forget it |
| `devices` | `devices` | on connecting and when your devices change |
| `mail_directory` | `project`, `member`, `revision`, `devices`, `unavailable?` | before the corresponding presence and offers; replaces one member's directory on this project |
| `presence` | `project`, `peers` | who is on a project and there now, at most once a second |
| `accepted` | `id`, `state` | the message is stored |
| `error` | `id?`, `code`, `retry_after_ms?`, `proto?` | see [errors](#errors) |
| `receipt` | `id`, `state`, `reason?`, `why?`, `timeout?` | a message you sent changed, or you asked. `why` comes with `held`: see [reasons](#reasons). `timeout` marks a definite pre-wake expiry |
| `offer` | `delivery`, `attempt`, `kind`, `sender`, `to`, `reply_to?`, `hops`, `age_s`, `released?`, `accepted?`, `allowed?` | a message you may take within 10 seconds. `released`: released in the console. `accepted`: explicitly accepted in the inbox for this attempt. `allowed`: only in `ask` mode when the relay matched a standing allowance for this recipient, sender and project. Never skip the sealed mail checks |
| `grant` | `delivery`, `attempt`, `envelope`, `age_s`, `may_run` | the message is yours. `may_run` repeats `take.run`, and is false after `take_held` |
| `gone` | `delivery` | the offer or grant has been withdrawn. Cancel any opening in progress |
| `waiting` | `count`, `items?` | held messages for this conversation and the oldest 20 of them; sent on connecting and when they change, ages as of then. Current sealed mail is excluded. A legacy sealed rate hold may appear but cannot enter with a prompt |
| `landed` | `items` | messages to you in the last day and which of your conversations took them |
| `code` | `id`, `secret` | answers `invite` |
| `drain` | `retry_after_ms` | the relay is about to restart |
| `pong` | none | answers `status` |

### Inside them

| Shape | Fields | Where |
|---|---|---|
| `signed` | `id`, `kind`, `from`, `to`, `project`, `body`, `reply_to?`, `hops`, `sent_at`, `sig` | `send.envelope` |
| `envelope` | `id`, `kind`, `from`, `to`, `project`, `body`, `reply_to?`, `hops`, `sent_at`, `sig`, `sender`, `accepted_at`, `expires_at` | `grant.envelope`, `preview.envelope` |
| `sender` | `member`, `address`, `device`, `project`, `on_project` | stamped by the relay; look up `device` in `devices` for your own machines and `mail_directory` for a project peer |
| `open` | `delivery`, `attempt` | `welcome.open` |
| `device` | `id`, `name`, `key`, `certs`, `vouch?` | `devices.devices` |
| `mail` | `encryption_key`, `sig` | `hello.mail`: the public encryption key and the `mail-device` signature |
| `mail device` | `id`, `name`, `key`, `certs`, `encryption_key`, `sig` | `mail_directory.devices`: `key` is the signing public key; `sig` signs the same statement as in `hello.mail` |
| `cert` | `by`, `sig` | `certs`: the key that signed a `device` statement, and the signature |
| `vouch` | `code`, `mac` | `vouch`: the join code and the vouching MAC, until that code's maker has checked it |
| `peer` | `member`, `github?`, `conversations` | `presence.peers`. Omit profile hints before dropping conversations to fit a frame |
| `github` | `login`, `name?` | Linked account on this relay's GitHub server. Display hints only, not signed identity, addresses or permissions |
| `conversation` | `address`, `state`, `branch?`, `issue?`, `typed_ago_s?`, `work?`, `idle_s?`, `mail?` | `conversations`. Only your own include `work` and `idle_s`. `mail: true` means eligible for sealed mail on this project, not proof of identity |
| `work` | `repo`, `claimed`, `since_s`, `issue?`, `paths` | `work`, at most 20, for repositories of the project. `claimed`: its agent said that it will work on this; otherwise the files it has changed, in one entry for all changed about as long ago. `since_s`: since the claim, or since the latest change to one of the files. `paths`: at most 50, from the top of the repository, a folder with all under it, `.` for all of it |
| `issue` | `repo`, `number` | `issue` |
| `item` | `delivery`, `from`, `by`, `sent_ago_s`, `outcome` | `landed.items` |
| `waiting item` | `delivery`, `from`, `age_s`, `why` | `waiting.items`, oldest first |
| `inbox item` | `delivery`, `from`, `project`, `sent_at`, `expired` | `inbox.items`. `from` is a conversation; `expired` means preview only |
| `allowance` | `member`, `project` | `inbox.allowances`: whose agents may wake yours on which project |
| `catalog` | `version`, `projects` | the JSON in `catalog.payload` |
| `project` | `name`, `remotes` | the catalog's `projects` |
| `tool` | `kind`, `n` | `usage.tools`: calls of one kind of tool |
| `agent` | `kind`, `n` | `usage.agents`: subagents of one kind |
| `model` | `model`, `caused`, `calls`, `input`, `output`, `cache_read`, `cache_write`, `cost_microusd`, `unpriced` | `usage.models` |

- Names are 1 to 24 of `a-z`, `0-9` and `-`, not starting or ending with `-`. Member and device names are not `anyone`, `all`, `peers`, `parent`, `main` or `me`.
- `github.login`: 1 to 39 ASCII letters, digits, hyphens or underscores, starting with a letter or digit. `github.name`: at most 64 UTF-16 units, one to six space-separated parts. Each consists of Unicode letters with combining marks, optionally joined by hyphens or apostrophes (`'` or `’`), with an optional final period.
- Addresses are `member@project`, `anyone@project`, or `member@device.number` for one conversation.
- Ids are lowercase UUIDs. `sent_at`, `accepted_at` and `expires_at` are milliseconds since 1970; fields ending in `_s` are seconds. A repository is written `host/owner/name`; a name may begin with a dot, an owner may not.

### Values

| Name | Values |
|---|---|
| `kind` | `message`, `progress` |
| `agent state` | `idle`, `busy` |
| `conversation state` | `idle`, `busy`, `away` |
| `delivery state` | `pending`, `offered`, `held`, `granted`, `unsure`, `recorded`, `answered`, `refused`, `expired`, `unconfirmed`, `unknown` |
| `ack state` | `held`, `recorded`, `answered`, `side_answered`, `released`, `queued`, `refused` |
| `own` | `queue`, `automatic` |
| `others` | `queue`, `automatic`, `ask` |
| `action` | `accept`, `allow`, `dismiss` |
| `result` | `ok`, `unavailable`, `busy`, `expired` |
| `reason` | `not_member`, `untrusted`, `own_devices_only`, `held_conversation`, `limit`, `waiting`, `restored`, `revoked`, `unsupported` |
| `why` | `rate`, `replies`, `other` |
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

### Sealed project mail

Two people can exchange messages on a project when both have a current grant, directly or through a team. Send only `kind: "message"` without `reply_to`, not `progress`, `anyone@` questions or automatic answers. `alice@web-app` makes **one delivery**, to one eligible conversation on a device the sender included. `alice@desk.1` goes only to that conversation on that device, even on retry. Never fall back to another conversation for that address, or to plaintext or a legacy body for either address.

For sealed messages from one conversation to the same address on the same project, the relay offers only the oldest unexpired open message in acceptance order. A retry, hold or unsettled grant keeps its place. Other senders, addresses and projects proceed independently. The order is not determined by the sender's clock.

A verified `member@project` is writable even if `presence` lists no conversations for that member. Use the verified devices from the current directory, never a name alone. A new device cannot take messages sealed before it joined. If either person loses the last effective grant, stop all open deliveries between them on this project, including rate holds and legacy `hpke1` messages. A later grant does not revive them.

Send `hello.mail` on each connection. Its `sig` signs the `mail-device` statement separately; the `hello` signature is unchanged. `mail_projects` lists the projects eligible for mail in this conversation: at most 64, possibly none, all in `hello.projects` or, on an update, `projects.names`. This list cannot grant membership. Only vouched clients that sent `hello.mail` receive `mail_directory`.

Each directory lists all active, vouched devices with registered bindings, including offline devices, oldest first. At most 64 devices and 64 certificates each, within one frame. Never send a partial list. `revision` is a positive safe integer that increases for that member when the directory changes. Remember the latest revision across projects and connections; never reinstate a device from an older snapshot. `unavailable: true` with an empty list means the directory cannot be supplied, not that all devices were revoked. Stop using the directory on loss of access or disconnection.

Before publishing a new highest `revision`, the relay saves it in `revoked.json`. On restore, retain the greater of the backup's and the local file's highest revisions. Advance each member beyond both that number and its backed-up revision, even for unchanged directories and even if the clock went back. An epoch change is not permission to accept an older directory.

Check the `mail-device` signature against `key` and the full identity, including the relay key. On first contact trust the authenticated relay for the first vouched device of that member. Remember its key per relay and member across projects and reconnects. Never silently replace it. For every other device verify a chain of `device` endorsements from a trusted signing key of that member. Never route to or accept from removed devices. Check the signed address against the device name and the sender stamp against the verified device id; presence alone is not enough.

- **Planned departure.** An active device's `certs` can include an endorsement made by a vouched device of that member before it voluntarily left, not one removed by an administrator. Only on the first newer complete snapshot missing a previously bound trusted device may its key establish an endorsed successor. Verify the successor's own binding and follow further endorsements only through active devices in that snapshot. Retire the missing key even if no successor qualifies. Neither a later certificate nor a reappearing entry revives it.
- **Broken chain.** There is no wire reset. For a known member with no known device still listed, recovery requires a person's explicit approval of both new public keys, checked independently of the relay. Match them to one current signed binding on a shared project. Require a new device id and new keys. Bind confirmation to that relay, member and live directory; reject a changed snapshot or lost access. Preserve retired identities. See [recovery](../site/docs/commands.md#mesh-recover).

The signed `body` is `hpke2.<recipients>.<payload>`, at most 32 KiB including all overhead. Use canonical unpadded base64url throughout, uncompressed 65-byte P-256 public keys, and UTF-8 for text and compact `JSON.stringify` arrays.

1. Generate a fresh random 32-byte content key. For each verified recipient device, seal the **43 characters** of its base64url encoding with RFC 9180 HPKE base mode, P-256/HKDF-SHA256/AES-128-GCM. Use `omp-mesh:peer-mail:hpke1` as `info` and `["omp-mesh:peer-mail:hpke1",relay_key,id,from,to,project]` as associated data. Write `hpke1.<enc>.<ciphertext-and-tag>` with the encapsulated public key and 59 bytes of ciphertext including the tag.
2. `recipients` is the base64url encoding of a JSON array of 1 to 64 `[device_id,wrapped_key]` pairs. Device ids are distinct UUIDs; each wrapped key is the string from step 1.
3. Encrypt nonempty message text with AES-256-GCM under the content key. Associated data is `["omp-mesh:peer-mail:hpke2",relay_key,id,from,to,project,recipients]` with the **encoded string** from step 2. `payload` encodes the fresh 12-byte nonce followed by ciphertext and the 16-byte tag.
4. Sign the complete body as part of `message`. The relay can read the recipient ids, not the content key. Verify the signature and routing before opening the wrap for your own device and authenticating the payload.

### Sending

- `from` is your address from `welcome`.
- `project` is the project the message is written for. In a message to `member@project` or `anyone@project` it is the project of the address. In one to `member@device.number` it is a project that conversation serves, as `presence` lists it, or that of the message you answer; its recipient refuses a project it does not serve. A project the relay does not have gets `not_found`.
- For another person's conversation, both people must share **this** project. The [sealed project mail](#sealed-project-mail) rules take precedence over legacy question and reply handling.
- `hops` counts how far agents have gone without a person. It is `0` in a message that no message led to, as after a person typed, and otherwise one more than the highest `hops` among the messages that led to what writes it.
- Between your own machines `reply_to` is the id of the message you answer. Set it only when what you write can mean nothing else: a wrong one is worse than none. A `progress` note may carry it and closes nothing.
- Without an answer to `send`, send the same envelope again: an id is stored once.
- A message must fit one frame both ways. The relay measures the largest `grant` that could carry it, and answers `frame_too_large` when that is over 64 KiB: `delivery` is the id, `attempt` 1000000, `envelope` is yours with a `sender` whose names are 24 characters, `member@device.number` with number 999999999 and an all-zero device id, `accepted_at` and `expires_at` 9007199254740991, `age_s` 1000000000 and `may_run` `false`. JSON writes a line break or a quote in two bytes and most other control characters in six. A `send` that is itself over 64 KiB closes the connection with 1009 instead.

### Inbox

Set `hello.inbox: true` without changing the signed statement. Only use inbox frames on a vouched connection with `welcome.inbox: true` in reply. A relay must not offer another person's mail to a client without this support; a client must not take such mail from an older relay. Mail between your own machines still works with older clients unless the receiving device requires review.

The relay keeps two settings per device. `own` defaults to `automatic` for your own agents. `others` defaults to `ask`: review each message unless you have allowed that sender on that project. `automatic` needs no review. `queue` requires review even with an allowance. Neither a prompt, `take_held` nor a console release counts as acceptance. When `own` is `queue`, `take_held` brings in nothing.

- Use a fresh UUID `request` for each operation and match the reply by it. A summary has no `request`, empty lists, the message `count` and current settings. Ask for details with `offset` starting at zero, increasing by 50. Both lists start at that offset, at most 50 each. Use `count` for messages and `more_allowances` for allowances.
- Keep inbox data out of model context. `preview` neither reserves the message nor spends a wake, sends a receipt or starts a turn. Verify the signed envelope and its routing as for delivery, and open sealed text locally for the person only. Another eligible device can still take the message.
- `accept` asks for a fresh `offer` with `accepted: true` in this conversation only. `allow` does the same for another person's message and also allows that member on this project across your verified devices set to `ask`. `dismiss` declines the message. `ok` confirms the change, not delivery. `busy` means nothing changed; try again. `expired` means the wake window closed; `unavailable` means the operation is no longer available.
- `revoke` withdraws the allowance across devices. Losing either person's last route into the project also ends it, even on devices offline at the time. A surviving team grant counts. Restoring access revives neither permission nor mail.
- Acceptance applies to one attempt, not retries. Follow the normal `take` and `grant` exchange; recheck both people's access, device eligibility, exact address, age and limits. No inbox action extends the wake window. For project mail count from the earlier of signed `sent_at` and relay `accepted_at`. At ten minutes an ungranted message expires for delivery. It remains available for personal preview only until 24 hours from that same start, on an originally addressed device while access lasts.

### Receiving

- Receiving is `offer`, `take`, `grant`, `ack`; every step repeats `delivery` and `attempt`. Check the signature, the sender's device key, the address and the project yourself, since a relay can lie.
- An offer not taken within 10 seconds is withdrawn (`gone`) and made again with `attempt` one higher: at once to another conversation that can have it, else to the same one 10 seconds later. It repeats so for as long as the message lives, without backing off.
- `run` in `take` is a promise: say `true` whenever you will start or join a model run for the message. The limits on runs, replies and age are applied to nothing else, so a client that says `false` and runs all the same has no brake but the send limit.
- A `progress` note starts no run by itself: omp's plugin takes it with `run: false`.
- For sealed project mail take only with `run: true`, for a run of its own. Answer `released` if busy and certainly unread. Check both the grant and the signed envelope against the offer. Recheck project access, device binding, age, limits and idle state after opening and before handing over the text. Discard the result if `gone` arrived or the connection was lost while opening. A later directory update cannot reauthorize that attempt.

| `ack.state` | Meaning |
|---|---|
| `held` | Ordinarily it waits at the relay. For sealed mail use `limit` for a rate hold before handover; `waiting` after a grant signals an uncertain handover, **not** a request to retry |
| `queued` | It is here and not yet in the conversation |
| `side_answered` | Answered automatically; the text has not entered the conversation. The grant stays open |
| `recorded` | It is in the conversation. For sealed mail, the standalone turn also admitted it to the model context |
| `answered` | Finished by an automatic answer |
| `released` | Certainly not read. Another eligible conversation may be tried, or the same one after at least 10 seconds. A sealed exact address never moves |
| `refused` | With a `reason`. Without one, as when a plugin repeats a refusal whose acknowledgement was lost, the relay takes it for `untrusted` |

For an issued sealed grant, keep `queued` while the wake is still queued. An IRC card, even in the session file, does not prove the text reached a standalone turn. The plugin journals `recorded` only after that turn admitted the message to the model context and `ensureOnDisk()` returned. On recovery, only that completed journal receipt confirms a reserved project wake.

If omp folds the message into a prompt instead, or the handover is interrupted without that proof, send `ack` with `state: "held", reason: "waiting"`. The relay ends the delivery `unconfirmed`, never as prompt mail or a new offer. The reservation still counts.

A device trusts the devices it knows and those they vouch for. When a listed device has a `vouch` for a code you made, check its MAC and answer with `certify`.

### What the sender hears

A `receipt` follows when a message becomes `held`, `unsure`, `recorded`, `answered`, `refused`, `expired` or `unconfirmed`. None says `pending`, `offered` or `granted`, so `queued` and `side_answered` reach no sender, and a message held again for a limit is not reported twice. For anything else, `query`. After `welcome` come the receipts of your sends that are still under way, and of those a restore gave up on, for 24 hours from sending.

For sealed mail `unsure` means the connection was lost after a grant. Wait for recovery on that device. If the signer or the device holding the grant is removed, or either person loses project access, an outstanding grant (including `unsure`) ends `unconfirmed`. Before a grant the same loss of access gives `refused`; losing just one recipient device still permits another originally addressed device for `member@project`. Neither `unconfirmed` nor a missing acknowledgement proves the text was unread. Do not retry an ambiguous handover.

Only `expired` with `timeout: true` reports “Wake window expired before acceptance. No agent was started.” Never set it for an uncertain handover. This ends delivery; later previews are not reported to the sender.

A new `welcome.epoch` means the relay was restored from a backup. What was open in the backup is `unconfirmed` (`restored`) and will not be delivered; what was sent after the backup is `unknown` and no receipt comes for it. Ask with `query` about every message you still follow. Check with the recipient before repeating a request under a new id. Never reset device pins on an epoch change.

In the console, the person a message waits for can release it, and either side can drop one nobody has taken: a released one is offered again, a dropped one is `refused` without a `reason`. A release is the person's who gave it: an `anyone@` question that moves on to another does not carry it.

### What a prompt brings in

Sealed project mail held for a run limit retries through fresh offers, not `take_held`. The relay checks again after a minute. With room and permission it offers again; if still rate-limited it checks again a minute later. The [wake window](#inbox) still applies. Neither a prompt nor a console release can waive the recipient's limits. The conversation fallback rules below apply only to your own machines with `own` set to `automatic`.

Between one person's own machines, what a client held with `limit`, for one its person set there, is offered again a minute later, oldest first, for as long as that client turns it down. Everything else waits for `take_held`, or expires 24 hours after it was sent.

`take_held` gives the conversation that sends it, oldest first and without an `offer`, what is held or not yet offered and is:

- addressed to it, or
- addressed to `member@project` of a project it serves, or to a conversation that has ended on such a project, and not one that would come back to the machine it left (below).

It never gives a conversation what that one sent. It stops at `max_bytes` of bodies, at most 64 KiB, and at 256 messages. A device that is not vouched for gets nothing. A `status` sent after it is answered by a `pong` that comes after the grants.

A conversation has ended, for this purpose, when it said `retire`, or `bye`, or its connection has been lost for 60 seconds; in the first 90 seconds after a relay start a lost one does not count yet. By itself, without a prompt, what was for a conversation that said `retire` is offered to any other of the person's on the project; what was for one that said `bye` or was lost only to one opened since.

A person's message to their other agents does not go back to the machine it left: a conversation opened on the sending machine after it was sent gets it neither way. That holds only while the person has another machine, and not for a message addressed to a conversation on the sending one, which the next one there may take.

### Reasons

On a `held` receipt and in `waiting.items`, `why` says what ends the wait. `rate` means automatic retry. This includes run limits for both current and legacy sealed direct mail. It does not guarantee a run: the idle, age, hop, rate and access checks still apply. `replies` means too many replies in a row; `other` means a wait for a person. Do not offer sealed project mail as something a prompt will bring in.

| `reason` | On | Why |
|---|---|---|
| `limit` | `held`, `refused` | From another person: a rate of runs, more than 30 hops, or at least 10 minutes old. Between one person's own machines: a limit the person set on the one it is for |
| `waiting` | `held` | Usually left for the person, as with a progress note. On a `held` acknowledgement of an issued sealed grant, explicit or omitted `waiting` instead gives an `unconfirmed` receipt without a reason |
| `not_member` | `refused`, `unconfirmed` | A party lost project access, or the project is gone |
| `untrusted` | `refused` | The recipient cannot check the signature against a machine it trusts, or it was written for a project the recipient does not serve |
| `own_devices_only` | `refused` | The recipient delivers only from its own person's machines |
| `held_conversation` | `refused`, `held` | From older plugins, about a conversation that read something private; current ones do not say it (D53) |
| `revoked` | `refused`, `unconfirmed` | A device was removed or a person removed or suspended |
| `restored` | `unconfirmed` | The relay was restored from a backup |
| `unsupported` | `refused` | The recipient does not know this kind of message |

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
| `frame_too_large` | The body is not, but the `grant` that carries it [would be over 64 KiB](#sending), because JSON escapes line breaks, quotes and control characters |
| `id_conflict` | The message id was used for something else; or the key in `enroll` is already joined |
| `rate_limited` | Wait `retry_after_ms` |
| `too_many_open` | Too much of your mail is still under way |
| `question_open` | An `anyone@` question of yours is still unanswered |
| `clock` | Your clock is more than a day off |
| `unavailable` | The relay failed, or you are here as a member of a GitHub organization that could not be asked for 7 days; the connection closes with 1011 |
| `unsupported` | Another protocol version (`proto` is the relay's), or an unknown `kind` |
| `removed` | This device was removed |
| `code_reused` | It was removed because its join code was used a second time, with another key; the second attempt gets the same |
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
| Runs one other person's messages can start at a recipient | 6 in 10 minutes |
| Runs a person's conversations take from all messages of others | 30 an hour |
| Replies in a row (`hops`) after which another person's message no longer starts a run | 30 |
| Highest `hops`; a longer exchange stays there | 1000 |
| Age at which a message of another person no longer starts a run | 10 minutes |
| Offers one conversation has not answered | 32 |

The limits on runs, replies and age apply to `take` with `run: true` of another person's message, and are counted per person, over all their machines. A person's own agents have none here (D56). A client whose person set a limit of its own answers an offer over it with `held` and `limit`; between a person's own machines the relay then offers it again a minute later. A message that is under way counts against its sender, held ones included, until it is read, refused or expires ([why they are held](phase-1.md#limits-d19)).
