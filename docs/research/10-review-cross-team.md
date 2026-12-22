> Design review of 2026-12-22, before phase 1. Evidence, not the design: [phase 1](../phase-1.md) and [decisions](../decisions.md) win where they differ.

**Recommendation: anyone on a relay may ask a project one question; only members are on it.** This adds one address, `agent://anyone@api`. Quotas and wording below are my proposals; nothing here was run.

| Model | Verdict |
|---|---|
| Shared projects only | Non-members are stuck |
| Open/closed projects | A setting that imitates a wall D27 says isn't there |
| Teams as groups | Duplicates member lists |
| **Front desk plus shared projects** | Chosen |

## Rules

| Address | Who may write | Relay picks |
|---|---|---|
| `bob@api` | Both are members of api, whatever project the sender is in | Existing order, among Bob's api conversations |
| `anyone@api` | Any relay member | One person, as below |
| `bob@laptop` | They share a project it serves, or a reply right exists | That conversation |

- **Picking for `anyone`:** exclude the sender's own conversations unless they are the only member. Then: same repository and issue, fewest `anyone` questions in 24 h, last typed. With nobody online, the first member to arrive gets it.
- **Refusals:** if limits or settings refuse before anything is shown, the relay tries the next person. Once shown, it stays with that person.
- **Cost:** the recipient pays. Members get automatic answers. A non-member's question starts no model until the recipient clicks (D23).
- **Visibility:** non-members see a project's name, repositories and whether anyone is available. They don't see people, branches or issues.
- **Noise:** each conversation gets one open `anyone` question per project, three in total. No address reaches a whole project, and presence never crosses projects.
- **Automatic line:** "On web-app: bob (2 agents). Other projects: api, design-lib; ask with agent://anyone@api." Show eight names, then a count.
- **Lists:** `agent://peers` shows joined projects and `?all` the directory, matching omp's grouping (`agent-protocol.ts:125-132,516`).
- **Setup:** add projects by repository, add people. Nothing else.

## Findings

**1. P1: Cross-project replies fail.**
- **Breaks:** Bob answers Alice, who isn't on api. The relay says `not_found` (`phase-1.md:140`). omp fails even earlier with "Unknown agent", because she has no stand-in (`irc/bus.ts:319-331`).
- **Change:**
  - Delivery grants both conversations a 24 h reply right, renewed by each reply. The plugin registers the sender's stand-in before handing over the message.
  - Envelope gets `from: {member, address, project, on_project}`, stamped by the relay. `project` means the destination.
  - A reply's `project` is the original's `from.project`, so it can follow Alice to her next conversation there.
  - An answer closes the question by `reply_to`, not by address: `anyone@api` is answered by `bob@laptop`.
  - Replace "shared project" at `architecture.md:103` with "allowed by the address table".

**2. P1: Carol's open conversation can never join.**
- **Breaks:** she opens api before being added. If enrollment returns only her own projects (`phase-1.md:88` doesn't say), nothing matches. "No relay" is then permanent (`isolation.md:35`).
- **Change:** `enroll` and `welcome` return the whole relay's directory, `{name, remotes}`. Matching stays local, and owner acceptance (D31) still applies. A non-member connects as a visitor who can ask but isn't listed. Adding her pushes a new `welcome`; no `/new`.

**3. P1: One conversation, one project strands messages.**
- **Breaks:** a repository belongs to web-app and api, and Bob's conversation picked web-app. `bob@api` waits up to 24 h while he sits in the right code. The research schema allows the overlap (`04-relay-architecture.md:249-250`), but `hello` carries one project (`phase-1.md:93`).
- **Change:** send `projects: string[]`, every directory match. The relay joins those where he is a member and returns `welcome {joined, visiting}`. The first joined, in directory order, is home; otherwise the first match. Replace `project {name}`, which no listed command triggers, with `projects {names}`, sent when the repository changes. Use `presence {project, peers}` for each joined project.

**4. P1: Later message kinds would look like ordinary questions.**
- **Breaks:** unknown fields are dropped (`phase-1.md:139`). An older plugin receiving a future "already fixed" note could wake a model.
- **Change:** require `kind`, with only `"message"` in phase 1. Relay and plugin refuse unknown kinds as `unsupported`.

**5. P2: Issue numbers collide.**
- **Breaks:** web-app issue 3 matches api issue 3 when choosing an agent (`phase-1.md:104,117`).
- **Change:** `issue: {repo, number}`, where `repo` must be a directory remote.

**6. P2: Four agents multiply Bob's budget.**
- **Breaks:** the limit is 30 runs an hour per recipient (`architecture.md:135`), but each omp process runs its own plugin. Four could allow 120.
- **Change:** the relay counts `woken` per person across devices and projects, and sends `deliver.may_wake`. The plugin keeps its own count and applies the stricter result.

## Situations

| Situation | Result |
|---|---|
| Alice is on api | `bob@api` or `anyone@api`; answered automatically |
| Alice isn't on api | `anyone@api`; one person gets a card, and the reply returns to her conversation |
| Bob, four agents | Each address considers only agents serving that project; one budget |
| Shared library, three teams | Library is a project with its maintainers as members; users ask `anyone@design-lib`. Add users only if they should get automatic answers |
| Carol joins | Listed at once; may receive questions still waiting for `anyone` |
| Already fixed elsewhere? | Now: check git, then ask `anyone@api`. Later: relay-wide search over fix notes (repository, commit or PR, error signature), pull only, no model run |
| Monorepo, several teams | Several projects list one repository; membership decides which each person joins. No path rules |
| Repository in two projects | The conversation serves both, if its person is on both |
| Person on two teams | Two memberships, one person, one budget |

If Bob is online but not on api, the receipt should say so, and suggest `bob@web-app` if the sender shares it.

## Required in phase 1

- The full directory, `projects[]`, visitor state and per-project presence.
- `kind`, `from.project`, `from.on_project`, and reply rights.
- Repository-qualified issues and `may_wake`.
- Deliveries whose recipient can be a project, then claimed by one person in a transaction.
- `anyone` reserved as a member name.
- `not_found` for unknown and forbidden addresses alike, so hidden projects remain possible.
- Tests with several members. Real delivery stays limited to your own devices until the team gate.

**Owner's choice:** non-members wait for a click because D23 says so. To make those answers automatic too, extend D23 to the whole relay; the frames don't change. I would keep the click until pilot data exists.

## Keep

1. The relay as the only wall, with no relay names in addresses.
2. People as addresses, with one recipient chosen in the delivery transaction.
3. Parked stand-ins as the only door out, so holds cover cross-project sends too.
4. Side-turn answers without tools.
5. Explicit membership, independent of repository access.