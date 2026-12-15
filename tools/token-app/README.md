# Agent Core (token relay)

Install the Agent Core app (`agent-core-relay`) in Rocket.Chat to let people
ask an agent a question with `/agent`, check its status privately and use
buttons on its answers. The relay forwards those actions to the engine. It
updates answers that the agent posted and sends private notices when a
request is queued or refused.

The relay uses its `user.read` permission to answer signed role checks.
Bot users can leave `view-full-other-user-info` off. With the optional admin
listener configured, workspace administrators can manage agents through
[`/agent-admin`](#admin-views-agent-admin). If your workspace also has an
Agents page, the relay can [check an entry before it is saved](#how-an-entry-check-is-passed-on-post-entry-check-021).

[Build the CLI and relay together](../../docs/deploying.md#build-from-source)
or run `npm ci --ignore-scripts` and `node tools/token-app/package.ts relay.zip`
from the checkout with Node 22. Add `--command <name>` to use a different command.
Add `--shortcuts qa,support` to also register `/qa` and `/support`. Each
shortcut sends its whole text to the agent of its own name, so
`/qa how do I verify?` asks the agent named `qa`. Without the flag no
shortcut is registered.

The relay holds no list of agents. It sends the name typed after `/agent`
(one leading `@` dropped) to the engine, and the engine looks it up among the
agents it runs now: an exact agent id first, then the one agent whose slash
alias, username or Agents page name (as a slug, such as `qa-scout` for
"QA Scout") matches. No match gets "There is no agent by that name here";
two or more get "More than one agent matches that name", naming neither. An
agent made or turned on from the Agents page answers by name at once, and
one turned off gets the "not available" notice.

`routes_json` is optional and empty by default. Use it only to point a name
at another agent, such as `{"qa": "stage3-scout"}`. To print it from the
host's registry, run `node tools/token-app/routes.ts <registry.json>` with
`--shortcut qa=<agent id>` for each override. It refuses an agent the
registry does not have, one name given for two agents, another agent's name,
or a name the relay would refuse.

## Settings

| Setting | What it holds |
| --- | --- |
| `engine_url` | The engine's base URL, such as `https://engine.example.com`. |
| `relay_secret` | The shared secret the relay and the engine sign their requests to each other with. |
| `routes_json` | Optional. Names people type after `/agent`, each mapped to an agent id, overriding the engine's own lookup. Empty (`{}`) by default; text that is not such a map refuses every slash command. |
| `admin_url` | Optional, `0.2.0`. The engine's admin listener as a scheme and host with no path, such as `https://admin.example.com`. Empty, `/agent-admin` says admin commands are not set up. |
| `admin_secret` | Optional, `0.2.0`. The secret the app signs admin requests with. It must equal the engine's `TOKEN_AGENT_ADMIN_APP_SECRET_FILE` value, be 32 to 4096 characters, and differ from `relay_secret`; otherwise `/agent-admin` sends nothing and says it is not set up. |
| `provisioning_user_id`, `provisioning_token` | Optional, `0.9.0`, both or neither. The user ID and a personal access token (made with **Ignore Two Factor Authentication**) of an administrator account. With both set, `/agent-admin agents create` asks only for a name, a model and where the agent answers, and `src/bot-provisioning.ts` makes the bot (`startBotUser`, `type: "bot"`, roles `bot`, this app's `appId`) and mints its token through the server's own REST API at `Site_Url` (ADR 0087). The provisioning token never leaves Rocket.Chat; only the minted bot token goes to the engine, sealed under `admin_secret`. Each attempt is recorded in the app's storage; only the creating request deletes its bot, on the engine's `agent-not-found`, and a create that stopped leaves an account (possibly still holding `user`, with no stored credential) that the form names for an administrator. Provisioning is refused while `Log_Level` is `2`, where Rocket.Chat would log the requests. Anyone with `manage-apps` can read the setting unmasked and act as that administrator, so use a dedicated provisioning account. Empty by default. |

Treat `relay_secret` like an administrator's password. Whoever holds it can
sign a request as the relay, so the engine answers that request as if any
person in the workspace had asked, and the relay accepts an update of any
agent's own answer. Rocket.Chat keeps app settings in its database, so its
database readers and backups hold a copy too. The engine's
`TOKEN_AGENT_PERSON_KEY_FILE`, a `0600` file that never leaves the engine
host, keeps the key that names a person in the question log and votes apart
from this secret. Without it the engine derives that key from the relay
secret, as earlier releases did, and whoever holds the secret could match
those rows to people. Setting the file later gives everyone new keys, so each
person's hourly and daily question counts start again.

Upgrading from 0.1.1 to 0.1.2 or later: Rocket.Chat does not remove retired app
settings during an in-place app update. To drop the retired
`agent_bot_users_json` field from the app settings page cleanly, uninstall
0.1.1 and install 0.1.2 or later fresh, then enter `engine_url` and
`relay_secret` (`routes_json` defaults to `{}`). An in-place upgrade keeps
working with zero untyped settings, and ignores the leftover field until the
app is reinstalled.

Upgrading to 0.1.3: upgrade the token relay app to 0.1.3 with or before the
engine when enabling `POST /notify` room hints. Against a pre-0.1.3 relay,
`POST /notify` returns HTTP 404 and the engine logs `token-agent-notify-failed`
at most once a minute per person per agent while everything else (mentions,
slash commands, live updates, Retry, and votes) keeps working.

Upgrading to 0.1.4: **install and enable token relay 0.1.4 before restarting
the token engine.** `0.1.4` keeps the exact same nine permissions (no new
permissions; `POST /asker-roles` reuses `user.read`). If the engine restarts
against a pre-0.1.4 relay, its startup `POST /asker-roles` self-probe receives
HTTP 404, marks `roleLookup` failing on `/healthz`, reports listening agents as
unavailable (`asker-roles-unavailable`) on the Agents page, and fails closed
on uncached asks until `0.1.4` is enabled and recovered on the next 30-second
re-probe or live lookup.

Upgrading to 0.1.5: **install and enable token relay 0.1.5 before setting
`TOKEN_AGENT_WORKSPACE_ROOT` or `TOKEN_AGENT_SANDBOX_URL` on the engine.** `0.1.5` keeps the same nine
permissions and the same `/update`, `/notify` and `/asker-roles` wire shapes;
it only adds the route for an approval card's buttons (`token-agent-approval`,
value `<decision>:<agentId>:<actionId>`, forwarded as a signed `approval`
event with the clicked message as the card), which file, command, and connector
approval cards all share. Against a `0.1.4` relay a card's
click does nothing and the card stays open until it expires. A `0.1.5` relay
with an engine that has no files, commands, or connector actions never sees a card.

Upgrading to 0.1.6: **upgrade the token engine before installing and enabling
token relay 0.1.6.** `0.1.6` keeps the exact same nine permissions in
`app.json` (zero new permissions and zero new API endpoints); it adds the
private `/agent <alias> status` (and `/<shortcut> status`) branch
(`src/status-view.ts`, ADR 0076)
and adds `federated: boolean` to `POST /asker-roles` (`src/asker-roles.ts`).
Against an older engine that does not accept `kind: "status"`, `0.1.6` maps the
engine's HTTP `400 { error: "shape" }` reply cleanly to `"Status check requires
a newer engine release."`. Against an older `0.1.5` relay, `/agent <alias>
status` forwards as a normal `kind: "slash"` question instead of a private
status check, and offline owner/admin status checks fail closed because the
4-key `POST /asker-roles` reply omits `federated`. Offline owner/admin status
checks also require `TOKEN_AGENT_RELAY_ROLES_URL` (or
`TOKEN_AGENT_RELAY_UPDATE_URL` / `TOKEN_AGENT_RELAY_NOTIFY_URL`) on the engine.

Upgrading to 0.1.7: no new route, so the usual order applies (engine first, then this zip).
`0.1.7` keeps the same nine permissions, API endpoints and wire shapes as
`0.1.6`. It shows an agent's name in the room hint and the private status
reply as inline code (`shownName` in `src/relay.ts`,
ADR 0037), so the
Rocket.Chat client shows the name as typed and never turns any part of it
into a link, a mention or formatting.

Upgrading to 0.1.8: engine first, then this zip. `0.1.8` keeps the same nine
permissions and adds one public route, `GET` and `POST /oauth-callback`
(`src/oauth.ts`): the page a person comes back to after signing in to a
personal connector. Rocket.Chat does not tell an app route who is signed in,
so the page asks the engine whose link it is and shows "Connect this account
to Rocket.Chat user @name?" with Connect and Cancel. Only Connect hands the
code to the engine, with the person's verified email addresses (read through
`user.read`) for the connector's email rule. The page refuses framing, sends
no referrer, is never cached and loads nothing from anywhere. It also forwards
the "New link" button on a sign-in card; only the person the card is for gets
a new link. The engine's `TOKEN_AGENT_OAUTH_REDIRECT_URL` is this route's
address, `<site>/api/apps/public/<app id>/oauth-callback`.

`0.1.8` also tells the voter privately, in the answer's thread, what a thumbs
click the engine took did: "Thanks, I've noted your 👎." for a first vote,
"Changed to 👍." for a switch, or "You already gave this 👍." for the same
vote again. The engine's accepted vote reply carries `recorded` (`new`,
`changed` or `same`); against an older engine without it, `0.1.8` shows the
first-vote note. The answer message itself never changes, since it is every
viewer's message and a vote is one person's.

Upgrading to 0.2.0: engine and app in either order. The existing routes keep
the same nine permissions and wire shapes. `0.2.0` registers `/agent-admin` (or
`/<command>-admin` when packaged under another name) and adds the two optional
settings `admin_url` and `admin_secret`; no setting is removed or renamed.
Until both are set and the engine runs its admin listener with the same
secret, the command only says it is not set up.

Upgrading to 0.2.1: engine and app in either order. `0.2.1` keeps the same
nine permissions and settings, adds no command, and adds one signed route,
`POST /entry-check`, which the Agents page server calls and which forwards to
the engine's existing `POST /v1/entry-check` at `engine_url`. Against an
engine that predates checks of brand-new agents, a new agent's check answers
`unknown-agent`; a bound agent's check is the same on both. Nothing calls
the route until the Agents page does, which is separate Rocket.Chat work.

Upgrading to 0.2.2: engine and app in either order. `0.2.2` keeps the same
permissions, settings, commands and routes. `POST /notify` also accepts the
engine's queued, busy and question-limit notices for live mentions
([Queued, busy and limit notices](#queued-busy-and-limit-notices-post-notify-022)). An
engine that sends them to an older relay app gets HTTP `400` `shape` and logs
`token-agent-notify-failed`; the mention then gets no notice, and room hints
and answers work as before. An older engine never sends them.

Upgrading to 0.3.0: engine and app in either order. `0.3.0` adds
`/agent-admin agents` and `/agent-admin agents <id>` and the **View agents**
button, with the same nine permissions, the same settings and no new route
the engine calls. The agents views need an engine that offers the agent
reads; an older engine answers `not-found`, and the views say "This engine
does not offer agent lists or details yet."

**Admin forms.** Before saving changes from a form, check that the
engine can verify requests signed with `rc-modal`. An older engine may
show the agent list while refusing form submissions. See
[Rollout and rollback order](../../docs/operating.md#rollout-and-rollback-order)
when replacing the relay and engine.

Relay `0.4.0` lets workspace administrators create, edit and remove admin
agents from `/agent-admin` forms in Rocket.Chat. The agents list adds a **Create**
button, admin agent detail views add **Edit** and **Remove** buttons (when
the agent has a stored revision and is not retiring), and `/agent-admin` adds
`agents create`, `agents edit <id>` and `agents remove <id>`. Earlier relays
only show agents. `0.4.0` keeps the exact same nine permissions in
`app.json`, the same five settings (no setting is added, removed or renamed),
and the same HTTP routes; it adds `executeViewSubmitHandler` under the
existing `ui.interact` permission. For the operator, agent writes require an
engine release that verifies `rc-modal` signatures and serves the admin routes
(`GET /v1/admin/routes`, `GET /v1/admin/agents/offer`, and
`POST /v1/admin/agents`, and `PATCH` or `DELETE` on `/v1/admin/agents/:id`)
running in `hybrid` or
`postgres-primary` mode with `TOKEN_AGENT_ADMIN_PORT` and
`TOKEN_AGENT_ADMIN_APP_SECRET_FILE` matching the app's `admin_url` and
`admin_secret`. Form writes need a live role lookup. Creating an agent or
replacing its token also needs token sealing: `TOKEN_AGENT_ADMIN_KEK_FILE`
must be set so the engine can store pasted bot tokens as `sealed-db` (without
it, creating an agent or replacing a token is refused with
`sealed-secrets-disabled`), and the engine's live role lookup to the relay's
`POST /asker-roles` must be configured (`TOKEN_AGENT_RELAY_ROLES_URL`, or
derived beside `TOKEN_AGENT_RELAY_UPDATE_URL` or
`TOKEN_AGENT_RELAY_NOTIFY_URL`) so the engine can check the acting
administrator on every write (without it, writes fail with
`503 role-lookup-unavailable`). Against an older engine without the
agent or form-read routes, the engine answers `404 not-found` and the views
say "This engine does not offer agent lists or details yet."

**Upgrading to relay `0.5.0`.** Install this relay before enabling
[personal connector tools](../../docs/connectors.md#personal-connector-tokens).
It forwards **Allow**, **Disconnect** and **Share in this room** clicks and
shows the asker a private room notice when the bot replies in a direct
message or asks them to send one. Earlier relays ignore all three buttons and
refuse the new notices. This upgrade keeps the same permissions, settings,
commands and routes.

## Why it asks for each permission

The manifest (`app.json`) asks for twelve permissions and no others.

| Permission | Why |
| --- | --- |
| `slashcommand` | Registers the `/agent` command (including `/agent <alias> status`), any shortcuts it was packaged with, and `/agent-admin`. |
| `ui.interact` | Receives clicks on Retry, thumbs, approval, Allow, Disconnect and Share buttons, opens and updates the `/agent-admin` views, and receives clicks and (from `0.4.0`) form submissions in them. |
| `api` | Serves the three signed routes the engine calls: `POST /update` to update an answer in place, `POST /notify` to send a private one-line room hint after a live mention or DM refusal (and, from `0.2.2`, a queued, busy or question-limit notice after a live mention), and `POST /asker-roles` to answer an asker's roles, type, active status, and federated status. From `0.2.1` it also serves `POST /entry-check`, which the Agents page server calls. |
| `networking` | Forwards a slash command, status check, Retry click, vote, approval click, Allow, Disconnect or Share click, or Agents page entry check to the engine, signed, and sends `/agent-admin`'s signed reads and (from `0.4.0`) agent writes to the engine's admin listener. |
| `server-setting.read` | Reads the five settings above. |
| `user.read` | Reads the app's own user (which sends private notices and is named as the editor of an update), checks the bot role and the target person's account, reads room memberships for `POST /notify`, `/agent` room hints, and `/agent-admin` agent forms, answers `POST /asker-roles` (`roles`, `type`, `isEnabled`, and whether the account is federated) without granting `view-full-other-user-info` to bots, and checks that the editor named in a `POST /entry-check` is active and holds one of the signed roles. |
| `room.read` | Reads a room's type, `slugifiedName`, owners and moderators so `POST /notify` can verify its target room and format a room hint, and `/agent-admin` can show visible rooms and verify the acting user's room rights before changing bot membership. The relay still never reads messages, threads, or history. |
| `room.write` | From `0.7.0`, used only in `src/room-membership.ts` when saving an agent in `/agent-admin`: adds the bot to newly selected rooms (`modify.getExtender().extendRoom(roomId, actor)` + `addMember(bot)`) and removes it from deselected visible rooms (`modify.getDeleter().removeUsersFromRoom(roomId, [bot.username])`), only after checking the acting person's own rights for each room in code. |
| `persistence` | From `0.9.0`, saves and clears bot setup attempts so administrators can see unfinished setups after a restart. No passwords or tokens are stored in those records. |
| `user.write` | From `0.9.0`, used only in `src/bot-provisioning.ts` when the one-step create form makes an agent's bot account (`modify.getCreator().startBotUser`), and to deactivate that bot if a failed create cannot delete it (`getUserUpdater().deactivate`). The app never calls `deleteUsers`, which would remove every bot it made. |
| `message.read` | Used only inside Apps-Engine's `modify.getUpdater().message(...)`, which loads the message so the relay can check its author, room and thread before it updates it. The relay never reads messages, threads, or history any other way. |
| `message.write` | Sends private notices that only the person sees, and saves an update of an agent's own answer: its text, its blocks and `parseUrls: false`, never its author, room or thread. |

It has no `threads.read`, `upload.read` or `scheduler`
permission.

## Admin views (`/agent-admin`)

`/agent-admin` opens a view of the engine's admin listener
(ADR 0079) for a workspace
administrator. `/agent-admin agents` opens the list of agents directly,
`/agent-admin agents <id>` opens one agent's details, `/agent-admin models`
opens model providers and route selection, and `/agent-admin votes`
opens the thumbs-down queue directly. From `0.4.0`, `/agent-admin agents
create`, `/agent-admin agents edit <id>` and `/agent-admin agents remove <id>`
open the agent forms directly. When the app is packaged under another command
name, that name replaces `agent`.
`src/admin-command.ts` reads the person's account live on every command,
button click and form submission, and goes on only for an active, local (not
federated) person who holds `admin` and no `bot`, `guest`, `anonymous` or
`app` role, the same rule (`relayAdministrator` in
`service/token-agent/wire.ts`) the engine applies to a relay app write.
Anyone else gets one private notice (or problem view inside an open dialog)
and nothing is sent.

Each view comes from one request signed `v1-admin` with `admin_secret` for
that administrator (`src/admin-request.ts`), within three seconds so it lands
inside Rocket.Chat's five-second window for a view. The first view opens with
`openSurfaceView`; its buttons replace it in place with `updateSurfaceView`,
echoing the view id Rocket.Chat gave it, so views never stack. A button
click in Apps-Engine `1.69.0` carries the view's id but not its `hash`, so a
page turn sends no hash. Submitted forms (`adminSubmit` in
`src/admin-command.ts`, from `0.4.0`) reply with `updateModalViewResponse`
echoing both the view's `id` and its `hash`, and disable the submit button
(`Submitted`) so a finished screen cannot be submitted again. Where a view
is, and which page, is a JSON string in its `private_metadata`, and each
button carries the state it moves to. A list shows 10 rows a page. The queue
asks the engine for one row more, so Next shows only when there is a next
page.

The agents views (`0.3.0`) read `GET /agents` or `GET /agents/:id`, signed for
the administrator who is looking, after a fresh check of their account. The
app pages the list ten at a time with **Previous**, **Next** and **Back**, and
each row has an **Open** button. The list also has a **New agent** button, and a detail view shows **Edit** and **Remove** for an
admin agent that has a stored positive revision and is not retiring, beside
**Back to agents** and **Overview**. Each agents button carries its next place
and a tag that `admin_secret` signs for the administrator who opened the view,
so the value holds neither their user ID nor the secret. A button whose tag
does not match, such as one altered, or one from another administrator's view,
opens page one for the person who clicked; so does a page that no longer
exists. An agent ID that is not a valid ID gets "Use an agent ID of up to 41
lowercase letters, digits and hyphens, starting with a letter or digit." and
no request.

The views use Rocket.Chat UiKit blocks. Engine values are plain text. The
first view shows the admin mode. The queue omits message text and room names.
Agent rows lead with the name, then the bot username, state, owner and ID.
Warnings explain holds and refused saves. Page agents are read-only here.
Edit them under **Administration → AI Center → Agents**. Details include the owner, revision, token state,
hold code when supplied, provider and model, room count, tool and skill names, question limits, browser
preview and session availability (with reason codes when present for a running
agent), and an `Internet:` summary line (saved setting, effective state and
usable approved-site count) when the engine reports internet state. List
and detail views never show a token, a token reference, a secret, a room ID, an
approved site name or the agent's instructions, and infer no state for a skill,
because the engine's reads carry none. A refusal is a fixed sentence per code,
as a private notice with `parseUrls: false` or, inside an open view, as the
view's text. The secret is never logged, shown or sent anywhere but in the
signature.

### Admin agent forms (`0.4.0`)

From `0.4.0`, `src/agent-form.ts` lets a workspace administrator create, edit
and remove admin agents inside `/agent-admin` modals. Registry file and Agents
page agents cannot be changed here: opening edit or remove for one shows its
owner summary instead of a form, and an admin agent with no stored revision
gets "This agent has no stored revision, so it cannot be changed or removed
yet."

Opening a create or edit form reads `GET /v1/admin/routes` and
`GET /v1/admin/agents/offer` (plus `GET /v1/admin/agents/:id` for edit or
remove). Each opening gives the modal a fresh UUID `callback_id` so
Rocket.Chat does not carry stale input values across openings, and signs
`{ id, revision }` for that administrator with `admin_secret` in
`private_metadata`. The form shares its field parsers and refusal sentences
with the CLI (`service/admin-client/agent-fields.ts`):

- **Fields:** See [Creating, changing and removing an admin agent](../../docs/using.md#creating-changing-and-removing-an-admin-agent)
  and [Computer controls and shared Internet access](../../docs/using.md#computer-controls-and-shared-internet-access)
  for the fields, limits and defaults (`src/computer-controls.ts` renders the
  **Computer** section and hides **Internet** and **Approved sites** while the
  server allows no internet and nothing is saved, which is the default on every
  install and during a runner egress outage or operator offline mode, and shows
  them up to the server's live offer once an operator opts in on Docker
  Compose). A pasted token is visible in
  its input, including after a field error; the form never loads the stored
  token.
- **Preserving existing state on edit:** The edit form loads an admin agent's
  editable fields (including rooms, command rooms, selected people,
  instructions and, when shown, saved approved sites), never loading a stored
  bot token or any secret. On submit it sends only changed fields, ignores
  selection order and approved-site line order or `#` comments so unrelated
  edits do not re-pin skills, rewrite unchanged lists or trigger a lowered
  internet-limit refusal, preserves operator-only subfields inside `roomScope`
  and `approvalPolicy` (`completeAgent`), warns before dropping deleted
  accounts under `selected_users`, and keeps deleted excluded accounts under
  `all_except_selected` bound by a signed tag on `callback_id`.
- **Submitting and custody:** `adminSubmit` re-checks `isAdministrator` live
  and verifies the signed `private_metadata` before any request; an altered
  or cross-administrator submission falls back to the agents list and writes
  nothing. Edit re-reads the current revision before `PATCH` and stops as
  stale if it moved, or stops with "Nothing changed." if no field or token
  changed. Create sends `POST /v1/admin/agents`, edit sends
  `PATCH /v1/admin/agents/:id` with `If-Match: "rev-<revision>"`, and remove
  (after a cancellable confirmation dialog) sends `DELETE /v1/admin/agents/:id`
  with `If-Match: "rev-<revision>"`. All three writes send
  `x-agent-core-interface: rc-modal` inside the `v1-admin` HMAC signature.
  When `GET /v1/admin/agents/offer` advertises `sealedBody: ["aes-256-gcm-v1"]`,
  the relay seals `POST` and `PATCH` modal bodies with AES-256-GCM under a
  purpose-bound `HKDF-SHA256` subkey derived from `admin_secret`, binds the
  request metadata in the AEAD associated data, sends
  `x-agent-core-body-encoding: aes-256-gcm-v1`, and computes the `v1-admin`
  HMAC over the sealed wire ciphertext (Encrypt-then-MAC). Against an older
  engine whose `/agents/offer` omits `sealedBody`, the relay refuses agent
  creation and bot token replacement with zero plaintext fallback while still
  allowing non-token edits. The relay sends a pasted token to the engine only
  inside that sealed body as `{ custody: "sealed-db", value }`. Its own log,
  result and error messages omit the value. A field error keeps the original
  form and pasted input visible.
  After a lost PATCH reply the app reads the agent once. It confirms the
  save only if the revision advanced, the submitted settings match and
  the edit did not replace a token. It never repeats the write. A create
  without selected skills omits warnings about inherited skills.
- **Outcomes:** Field-specific validation or engine refusals return
  `viewErrorResponse` so the form stays open with entered values intact and an
  inline error on the relevant control. Whole-request refusals update the
  dialog with a fixed sentence and a **Reopen** button. Successes update the
  dialog with `"Created <id>."`, `"Saved <id>. Changed: ..."` (plus counts for
  any removed rooms, command rooms, approved sites, tools, skills or selected
  accounts), or `"Removed <id>."`, the new revision, and **Back to agents**.

### Admin connector options directory (`/agent-admin connectors`)

`src/connector-views.ts` adds read-only `/agent-admin connectors` and
`/agent-admin connectors <id>` views (and a **View connectors** button on the
`/agent-admin` home view) using the same nine permissions and five settings:

- **Trusted local catalogue and live status:** Lists setup options bundled from
  `service/admin-client/connector-catalogue.ts` ten a page (`Previous`, `Next`,
  `Back`), and reads `GET /v1/admin/connectors/catalogue` signed for the acting
  administrator. All text renders as `plain_text` (`emoji: false`), never
  Markdown, with zero writes to the engine and zero echoed dynamic engine text
  or credentials. Connector detail and pagination buttons carry an
  `admin_secret` HMAC tag bound to the acting administrator. Altered or cross-administrator
  values reset to page one, and unknown or forged direct IDs fail locally with
  zero engine requests.
- **Honest status and older-engine fallback:** Reports configured counts and
  how many have approved tools available (`tools available`, never `connected`,
  and never implying per-user sign-in or live provider checks), `Connectors
  off`, `Status unavailable`, or `Status unknown` for newer options omitted by
  the engine. Against an older engine returning HTTP `404`, the directory stays
  browsable and clearly states that connector status is unavailable on that
  engine.

### Admin model provider and route views (`/agent-admin models`)

Relay `0.6.0` adds model management. The files
`src/model-views.ts` and `src/model-flow.ts` implement the
`/agent-admin models` UiKit flow (ADR 0079,
section 11) against the engine's provider and selection routes under the same
nine permissions and five settings:

- **Providers and routes:** Reads `GET /v1/admin/providers` and
  `GET /v1/admin/routes`, showing each provider's key state (`set`, `missing`,
  `unreadable`) and route counts (enabled and disabled), plus a read-only
  **View routes** list of enabled file and admin routes. All provider and
  engine strings render as `plain_text` (`emoji: false`), never Markdown, and
  every navigation button and modal `private_metadata` carries an
  `admin_secret` HMAC tag bound to the acting administrator.
- **Two-step provider add/edit and destination-bound key updates:** Step 1
  collects provider ID (up to 63 lowercase letters, digits and hyphens so
  `@<id>` stays within 64 characters), kind, data policy, and (for **Other**)
  base URL, plain-HTTP confirmation (`only for an http:// address`), and API
  format with zero key input, validating form inputs before advancing to Step
  2. Step 2 and **Set key** hold only the key input with **Save** and **Close**
  and no block-action elements. Both require `GET /v1/admin/agents/offer` to
  advertise `sealedBody: ["aes-256-gcm-v1"]` and seal the request body
  (`rc-modal`) with zero plaintext fallback. Step 2 submits entry and key
  together in one `PUT /v1/admin/providers/:id` (with `If-Match` when a
  revision exists); **Set key** sends `PUT /v1/admin/providers/:id/key` with
  the `destination` digest the view was built from. Keys are never stored in
  modal metadata, logged or echoed.
- **Model selection, review and partial-apply recovery:** Reads configured
  admin routes (with `enabled` state) from `GET /v1/admin/providers` and
  `GET /v1/admin/providers/:id/models` so disabled routes and orphan routes no
  longer returned by the provider are never omitted from the baseline. Listed
  providers (`listed: true`) page ten models at a time, newest first, with
  search, orphan rows labelled `"not in provider list"`, and per-row
  labels/checkboxes (disabling new ticks below 4,000 context tokens or marked
  non-routable) while preserving the complete selection across pages, searches
  and untouched enabled or disabled routes. Unlisted providers (`listed:
  false`) show **Type model ids** prefilled with all configured routes
  (sealed on the wire; refused lines are mapped by line number from engine
  `fields` and never echoed). **Review** calls
  `PUT /v1/admin/providers/:id/selection?dryRun=true` before any write, and
  **Save** applies the reviewed selection with `ifRevision` and re-reads
  `/providers`, `/providers/:id/models` and `/routes` before rendering the
  result, including **Keep what is live** (`discard-held`, preserving disabled
  routes even when `/models` is unavailable) and operator recovery text on
  `partly-applied` / `not-applied`.
- **Compatibility with older engines:** Against an engine without `/providers`,
  `/agent-admin models` answers `"This engine does not offer model provider
  management yet."` while `/agent-admin`, `agents`, and `votes` continue to
  work unchanged.

For a signed read (`GET`), the engine trusts `admin_secret` alone: whoever
holds the secret can read the admin overview, the agents (including stored
admin-agent documents from both the list and detail routes, without bot tokens
or token references) and the thumbs-down queue as any actor, so the
administrator check on reads is this app's, not the engine's. For a signed write (`POST`, `PATCH`, `DELETE`),
the engine checks the signed actor live via `POST /asker-roles` and enforces
the Class 2 allowlist, the offer and operator-only boundaries, so an
`admin_secret` holder who names an active local workspace administrator can
also change admin agents within those limits. Keep `admin_secret` as close as
`relay_secret`.

## How an update is checked

`POST /update` changes a message only when every check passes:

1. The body carries a valid signature of the relay secret and a timestamp
   within five minutes.
2. Its nonce has not been seen in the last ten minutes.
3. The signed body names the bot user that wrote the answer (`botUserId`).
4. Updates carry a monotonic `seq` integer and an optional `final` flag, and
   all mutations to a message (updates and Retry row removal) are serialized
   per message on the relay. Any update with `seq` less than or equal to the
   last committed `seq`, or any update after a committed `final: true`, is
   refused with `409` (`stale`) so older progress can never overwrite a
   finished answer in normal running.
5. The message was written by that bot user, in the named room and thread,
   and the author holds the `bot` role: an Agents page bot (`type: "bot"`)
   or a REST-made token bot (`type: "user"`). A person's or an app's message
   is refused as `author`.

A taken Retry click removes the Retry row the same way: the engine's answer
to the click names the bot user, and the same author check runs.

## How room hints work (`POST /notify` and `/agent`)

When a person who is allowed to ask an agent mentions it live in a room where
it does not work (`room-not-listed`, `room-not-joined`, or `room-type`, never
livechat), or DMs an agent whose listed rooms they do not belong to
(`asker-no-allowed-room` in a two-person DM), the engine sends a signed
`POST /notify` request to the relay app (`src/notify.ts`). `POST /notify`
sends one private ephemeral notice only when every check passes:

1. The raw body is at most 16 KiB (`413` `size` otherwise), carries a valid
   HMAC-SHA256 signature of `relay_secret` with a timestamp within five minutes
   (`401` `signature`), and matches the strict structured payload only
   (`nonce`, `agentId`, `botUserId`, `roomId`, `userId`, `agentName`,
   `roomIds` up to 50 IDs, `dmAllowed`, and optional `notJoined` boolean; or
   `reason: "room-removed"` with `agentName` and optional `threadId`; `agentName` is 1 to 80 characters
   with no control characters, brackets, backticks, or `://`; `400` `shape`).
2. Its UUID nonce has not been seen in the last ten minutes (`409` `replay`;
   the replay cache holds up to 10,000 entries and returns `429` `busy` when
   full).
3. `botUserId` is a bot user (`type: "bot"` or `"user"`) holding the `bot`
   role (`403` `bot`).
4. Target `userId` is an active (`isEnabled: true`) `type: "user"` account
   with none of the `bot`, `guest`, or `anonymous` roles (`403` `user`).
5. Target `roomId` is a public channel (`c`), private group (`p`), or direct
   message (`d`), and for `p` or `d`, the target user belongs to that room
   (`403` `room`).
6. The relay formats the fixed one-line room hint itself from live room
   memberships (`roomHint` in `src/notify.ts`): when `notJoined` is true, it
   returns `` `<agentName>` isn't in this room yet. Anyone who can add members
   here can add it, then ask again. `` directly; otherwise it writes
   `<agentName> does not answer in this room.` plus only the listed public
   channels the bot is in now and private groups both the bot and the person
   are in now (up to 5 by `#slugifiedName`, with `and N more` when more match),
   plus `in a direct message` only when `dmAllowed` is true. If zero visible
   rooms remain and `dmAllowed` is false (and `notJoined` is not true),
   `POST /notify` returns HTTP `200` with
   `{"notified": false, "reason": "no-visible-destination"}`, sends no notice
   (live silence), and leaves the cooldown untouched.
7. A 60-second per-agent, per-person cooldown applies (bounded at 10,000
   entries); repeat requests within 60 seconds return HTTP `200` with
   `{"notified": false, "reason": "cooldown"}` and send no second notice.
8. The notice is delivered privately to that person only via `notifyUser` with
   `parseUrls: false` and `groupable: false`, posting nothing to the room.

`/agent` (and packaged shortcut) room refusals and DM `asker-no-allowed-room`
refusals use the same formatter (`formatRoomHint` in `src/notify.ts`) when the
engine returns `hint` and `botUserId`. Unlike `POST /notify`'s live silence on
zero visible destinations, `/agent` still shows the generic opening line
(`"<agentName> does not answer in this room."`) without leaking any private
group names. When no hint is returned or readable, the relay falls back to
`"This agent does not work in this room."`. Because the engine checks the
asker before the room, unauthorized askers never receive a room hint.

## Queued, busy and limit notices (`POST /notify`, `0.2.2+`)

When an allowed person @mentions an agent live and the engine accepts the
question but it has to wait (behind an earlier question in the same memory
thread, or for one of the agent's or the host's run slots), the engine sends a
signed `POST /notify` with `reason: "queued"`. It sends one per question even
if the question waits more than once. When the engine refuses the mention as
busy, it sends `reason: "busy"` (the agent's run and queue places are full) or
`reason: "user_busy"` (the person's own running limit). When it refuses the
mention under the person's question limits, it sends `reason: "hourly_limit"`
or `reason: "daily_limit"`, and `reason: "questions-disabled"` when the
agent's hourly or daily question limit is `0`. Slash commands, Retry and
approval clicks show their own private notice inline instead. Mentions read
on catch-up after a reconnect and DM messages without an @mention get none of
these.

The body is `nonce`, `agentId`, `botUserId`, `roomId`, `userId`, `reason` and,
when the mention was in a thread, `threadId`, and nothing else. The relay runs
the same signature, nonce, bot, person and room checks as for a room hint
(steps 1 to 5 above), then shows the person one fixed line it writes itself:

- `queued`: `"Your question to this agent is queued behind other questions."`
- `busy`: `"This agent is busy right now. Try again in a moment."`
- `user_busy`: `"Your earlier question to this agent is still running. Try
  again once it has answered."`
- `hourly_limit`: `"You've asked this agent as many questions as it takes in
  an hour. Try again later."`
- `daily_limit`: `"You've asked this agent as many questions as it takes in
  a day. Try again tomorrow."`
- `questions-disabled`: `"This agent is not taking questions right now."`

Relay `0.5.0` adds two notices for personal accounts. Each redirected
question gets its own notice, without the cooldown.

- `answered-in-dm` shows "I answered you in a direct message."
- `ask-in-dm` shows "Ask me in a direct message to use your own account."

The line goes privately to that person only, in the mention's thread when
there is one, with `parseUrls: false` and zero room messages. For queue and limit notices the 60-second
cooldown is per agent, person and outcome, so one outcome's notice never
silences another outcome's notice or a room hint. The engine keeps the same cooldown before it
sends. The line promises no time; a queued question still runs only if the
agent is running and the person and room still pass its checks when its turn
comes.

## How private status works (`/agent <alias> status`, `0.1.6+`)

When the text after the agent alias (or packaged shortcut) is the single word
`status` (case-insensitive; longer questions containing `status` still forward
as `kind: "slash"`), `RelayCommand` calls `statusFor()` (`src/relay.ts`)
instead of starting a model turn (ADR 0076):

1. **Local shape pre-validation:** before calling `forward()`, `statusFor()`
   checks that `user.id` and `room.id` match `idPattern`, that `user.username`
   is 1 to 120 characters with no `:` (federated usernames receive the local
   `"You can't ask this agent."` notice), and that `room.type` is `c`, `p`, or
   `d` (other room types receive `"This agent does not work in this room."`).
   Because malformed caller or room shapes never leave the relay, an engine
   HTTP `400 { error: "shape" }` reply reliably indicates an engine release
   from before ADR 0076 and renders `"Status check requires a newer engine
   release."` (`status-unsupported`).
2. **Forward-compatible validation and rendering (`src/status-view.ts`):**
   `statusNotice()` checks every known field in `answer.status` against the
   engine's closed sets and bounds (`agentName`, `state`, `modelRoute`,
   `routeState`, `toolsActive`, `files`, `commands`, `connectorActions`,
   `memoryRetentionDays`, `questionLimits`, and optional `serviceVersion`,
   `toolsWithheld`, `commandsRoomRestricted`, `routeReason`,
   `withheldReasons`, `budget`, and `metrics`). Any known field outside its
   closed set or bounds rejects the whole payload and falls back to `"This
   agent is not available right now. Try again in a moment."`. Unknown extra
   fields added by newer engine releases are ignored and never displayed.
3. **Private plain-text delivery:** `statusNotice()` formats fixed lines with
   `modelRoute` wrapped as inline code (so no host becomes a clickable link per
   ADR 0037) and
   delivers the result only to the caller via `notifyUser` (`parseUrls: false`,
   `groupable: false`), posting nothing to the room.

## How an entry check is passed on (`POST /entry-check`, `0.2.1+`)

Pair relay `0.8.0` or later with the Agents page that sends `engineId` on signed
entry checks (F1 in ADR 0086).
The page update for report `1.10.0` (F2a) does not call `/entry-check`.
Entry checks use no extra permissions or settings. Relay `0.9.0` adds
`user.write` and `persistence` for bot setup.

Before an Agents page editor saves an agent, the page can ask the engine
whether it would run that agent as saved. The browser cannot reach the
engine, so the Rocket.Chat server asks this app, and this app asks the engine:

1. The Rocket.Chat server authenticates the editor, checks the AI licence and
   authorizes the create or update. It then signs, with `relay_secret`, a
   body naming the editor's user id, the ids of the workspace roles that
   grant `manage-ai-agents` now, the engine ID, the agent's seat id and the candidate
   record. Neither the user id nor the roles come from the browser.
2. The app checks the signature within five minutes (`401`), the nonce
   against a bounded ten-minute replay cache (`409` replay, `429` when the
   cache is full), the size at most 68 KiB, the engine's 64 KiB record cap
   plus 4 KiB (`413`), at most 50 role ids of at most 64 characters each, and
   the `kind` and shape (`400`).
3. It reads the editor through `user.read` and refuses with `403` unless that
   user exists, is active and holds one of the signed roles. A failed lookup
   answers `503`.
4. Only then does it send the engine ID, seat id and record to the engine's
   `POST /v1/entry-check` at `engine_url`, with a fresh signature and nonce,
   and return the engine's status, verdict and advice unchanged. A missing or
   invalid engine answer becomes `503`.

None of the refusals in steps 2 and 3 reaches the engine. The app decides no
zones and writes no advice: the verdict and its fixed advice are the
engine's ([wire details](../../docs/agent-builder-contract.md#active-token-engine-and-token-relay-routes)).
The page blocks Save on a `200` refusal. The app returns `409 engine-mismatch`
and `400 unknown-agent` unchanged so the page can warn the editor and continue
when a check could not run.

## How asker roles are read (`POST /asker-roles`, `0.1.4+`)

Because a bot token's `users.info` call omits `roles` for other users under
default Rocket.Chat permissions, the engine calls signed `POST /asker-roles`
(`src/asker-roles.ts`) to check an asker's roles without granting
`view-full-other-user-info` to the `bot` role:

1. Raw body at most 16 KiB (`413` `size`), valid HMAC-SHA256 signature of
   `relay_secret` within five minutes (`401` `signature`), strict JSON body
   with only `nonce` (UUID) and `userId` (`400` `shape`), and a 10-minute
   nonce replay cache bounded at 10,000 entries (`409` `replay`, `429` `busy`).
2. Reads the user via `read.getUserReader().getById(userId)` (`user.read`).
3. Returns minimal zero-PII JSON only:
   - Found (`0.1.6+`, 5 keys): HTTP `200`
     `{"found": true, "roles": [...], "type": "...", "active": true|false, "federated": true|false}`
     (`active` mapped from `user.isEnabled === true`; `federated` added in
     `0.1.6` from `user.federated === true`, `user.isFederated === true`, or a
     `:` in `user.username`, without returning `username`). If `roles` or
     `type` is unreadable on a found user, the endpoint fails closed with `500`
     `user` rather than returning empty roles.
   - Not found: HTTP `200` `{"found": false}`.
   Never returns emails, phones, display names, usernames, custom fields,
   services, or tokens.

Any other request gets a fixed refusal and changes nothing. The app's log
names only the refusal's reason (`token-relay: update refused (<reason>)`,
`token-relay: notify refused (<reason>)`,
`token-relay: asker-roles refused (<reason>)`, or
`token-relay: /entry-check refused (<reason>)`), never the request body, room
names, user names, or message text, and the entry-check line never names the
record, the editor or the roles.

The nonce replay caches, per-message ordering table, and room-hint cooldown
table live in the app's process memory for their windows (ten minutes for
nonces, matching the engine's `/relay` cache, and 60 seconds for room-hint
cooldowns). If the app reloads
mid-window, an already-signed update can only re-apply that same bot's
approved text and blocks within the remaining window.
