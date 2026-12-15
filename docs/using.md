# Asking the agent

This guide is for anyone asking an AI agent questions in Rocket.Chat. Use it to
ask a question, follow up in a thread, work with optional agent files and
approval cards, and understand refusal or failure messages. Examples use
`/agent <alias> <question>` (forwarded by the Agent Core relay app,
`tools/token-app/`). Words in links are in the [glossary](glossary.md).

Behind each bot is the token engine running its AI [agent](glossary.md#agent),
which sends your question and tool results to the agent's configured
[model provider](glossary.md#model-and-model-provider).

## Quick start

1. Go to an allowed room the bot is in, or open a two-person direct message
   with the bot (when the agent allows direct messages).
2. Type `/agent <alias> <question>` (or a packaged shortcut) or mention the bot
   with your question.
3. Read the answer (in a thread under a channel or group mention, in one
   message for a slash command, or directly in a direct message). Mention the
   bot in a thread to follow up, or reply directly in a direct message.

`<alias>` is the agent's short name, such as `help` in the examples below. To
find it, mention the bot and ask "what can you do?"
([Asking the bot about itself](#asking-the-bot-about-itself)). You know your
question was accepted when the bot posts a working message. A question that
has to wait for its turn gets that message when the agent starts on it
([While it works](#while-it-works)).

```text
/agent help how do I configure allowed rooms?
/agent help which release fixed https://github.com/acme/app/issues/<number>?
```

## Who can ask, and where

Access depends on both the agent's per-user asker scope (`askerScope`:
`all_users`, `selected_users`, or `all_except_selected`, refusing federated
users, apps, typed bots, and inactive accounts, plus guests, anonymous users,
and REST-created bots whenever a role source such as the Agent Core relay app
is configured) and its room scope (`roomScope`: `channels_only`,
`channels_and_dm`, or `dm_only`, plus the bot being a member of the room; see
[allowed rooms](glossary.md#allowed-rooms)).

The engine checks who is asking before checking the room. If you are not
allowed to ask an agent, mentioning it stays silent (and `/agent` answers only
`"You can't ask this agent."`), so unauthorized users never learn where an
agent works. If you are allowed to ask an agent and mention it live in an
unallowed channel or private group, or direct-message an agent whose listed
rooms you do not belong to (`asker-no-allowed-room`), the Agent Core relay app
sends only you one private line naming where you can ask it instead (public
channels the bot is in now, private groups both you and the bot are in now, up
to 5 by name, and direct messages when allowed), posting nothing to the room.
Live asks stay completely silent when no visible room and no direct message are
available to name (for example a private-only agent whose groups you are not
in). Live `/notify` hints apply a one-per-minute cooldown per agent and
recipient while the cooldown entry is retained (entries may be evicted under
cap). Running `/agent` in an unallowed room or non-member direct message
returns the same private line inline without a cooldown (keeping only
`"<Agent> does not answer in this room."` when nothing visible can be named, or
falling back to `"This agent does not work in this room."` when no hint is
available or on a DM `room-not-joined` refusal).

- In `channels_only`, you can ask only in a listed channel or private group the
  bot is in; direct messages are always refused.
- In `channels_and_dm`, you can ask in a listed channel or private group the
  bot is in, or in a two-person direct message with the bot if you also belong
  to at least one of those listed rooms.
- In `dm_only`, you can ask only in a two-person direct message with the bot;
  channels and private groups are always refused, even when `roomIds` is
  non-empty. When `roomIds` is empty, no listed-room membership is required;
  when `roomIds` is non-empty, those listed rooms still cannot be asked in
  directly and instead restrict who may use the direct message (you must belong
  to at least one listed channel or private group the bot is in).

| Where | How to ask |
| --- | --- |
| An allowed channel or private group the bot is in | `/agent <alias> <question>`, or [mention](glossary.md#mention) the bot with your question |
| A thread in such a room | Mention the bot, or use `/agent <alias> <question>` in the thread |
| A two-person direct message with the bot (when DMs are allowed) | Plain message, or `/agent <alias> <question>` |

Pick the bot from Rocket.Chat's mention list so its username is written. Each
bot answers only its own mentions; mentioning two bots asks both. A
[group direct message](glossary.md#direct-message-and-group-direct-message)
(3+ people) is refused by the token engine.

## What the bot can see and do

Each agent uses only the tools that the people who manage it have turned on.
If you need one it doesn't have, ask your workspace administrator. All built-in
external data tools are read-only: the agent cannot edit GitHub issues, change
Jira tickets, or post in another room. MCP connectors are read-only too, unless
the operator turned on connector actions; then a connector tool can change a
record in its system, and each such call waits for an approval card unless its
administrator lets it run without asking
([Connector calls that change something](#connector-calls-that-change-something)). When an operator
enables agent files on the engine and an administrator ticks **Files** for that
agent, the agent can also keep working files inside its own fenced folders and
ask your approval before deleting a file or saving to the room's shared folder
([Working files and approval cards](#working-files-and-approval-cards)). Ask
the bot about itself to see what it reads and whether Files is on. Earlier
conversation evidence stays available after a source is switched off.

An agent that reads files can also look at a screenshot or picture you post in
its thread, if the model it answers with can read images. If it cannot, the
agent says so, and you can describe what the screenshot shows in words or post
the log instead. Ask the bot about itself: its `images` fact says whether it
reads images. An administrator gives an agent images by choosing a model that
reads them ([Images for Agents page agents](configuration.md#images-for-agents-page-agents)).

Possible read-only sources (each off until enabled): Rocket.Chat
threads/files/listed rooms, public Rocket.Chat documentation (Rocket.Chat
documentation only; your own documentation needs a connector), GitHub
issues/PRs/releases/code, Jira issues, public weather forecasts, public web
search, and operator-approved external MCP connectors (read-only unless
connector actions are on). See
[How it works](how-it-works.md#what-it-can-read) for the full built-in tool
list and [Connectors](connectors.md) for MCP connectors.

Each bot has its own allowed rooms, conversation memory, and daily spending
limit. If an administrator removes a bot, any new bot created later starts
fresh and never inherits the removed bot's conversations, votes, or approvals.

## What you see

### When you ask

- **`/agent` in a room or thread:** Rocket.Chat does not store slash commands
  as messages, so the bot posts one message that starts with your question
  (for example `@requester asked: ...`) and holds the answer below it.
- **Mention in a channel or group:** your message is already visible, so the
  bot answers in a thread under it (or in the existing thread) without
  quoting.
- **Direct message:** the bot answers directly in the direct message (or in
  the existing thread when you ask inside a DM thread) without quoting.
- **A question that may use your own account:** if you connected your own
  account for one of an agent's tools, and the agent also takes direct
  messages, a question you ask it in a channel or private group is answered
  in your direct message with the bot. The answer stays there unless you
  share it. In the room, only you see a short note: "I answered you in a direct message." If
  the bot cannot open that direct message, the note says "Ask me in a direct
  message to use your own account." and nothing else happens. The answer in
  the direct message does not see files on your question or the rest of the
  thread you asked in, so attach a file in the direct message to ask about
  it. People in the room can tell that you connected an account, because your
  question gets no answer there. If the bot cannot check your connection,
  it can still answer in the room without using your account. Send private
  questions directly to the bot.
- **Files on your question:** when you attach files to the message that
  mentions the bot, or to your direct message, the bot is told each file's
  name, type and id (never its contents), up to ten. Rocket.Chat posts each
  extra file as its own message, so when your question carries a file, the
  files you post right after it count too: with no text, in the same place,
  within a minute, and before anyone else writes there. The bot takes them
  in a moment after your question arrives; in a direct message they are then
  part of your question, and a file that arrives later gets its own answer
  instead. A question of files with no text works the same way, its first
  file being the question. Attach the files to
  the question itself: a question typed first with files dragged in later is
  not read with them, so ask again with the files attached. It can then read
  them when the agent has **Attachment read** on, with the same room and
  thread checks as any file read. Retry tells it the same files again. A
  `/agent` question carries no files, because Rocket.Chat does not store it
  as a message.

### While it works

Each token agent posts an opening working message when it starts on your
question (quoting a slash-command question above it). A question waits first
when an earlier question in the same thread is still running or when the
agent or the host has no free [run slot](glossary.md#run-slot). If you asked
by live @mention and it has to wait, the Agent Core relay app (`0.2.2` or
later) shows only you one private line, `"Your question to this agent is
queued behind other questions."`, at most once per question and once a minute
per agent. Nothing is posted to the room. When the token relay
app's update URL (`TOKEN_AGENT_RELAY_UPDATE_URL`) is configured, the engine
updates that message in place via signed `POST /update` with live progress
steps, elapsed time, and checked drafts as it works, then replaces it with the
final answer; if a progress update fails, later progress edits use plain-text
`chat.update`, and if the final in-place relay update fails, the agent falls
back to posting a new plain-text message in the thread (with no buttons). When
`TOKEN_AGENT_RELAY_UPDATE_URL` is unset, the agent updates the message via
plain-text `chat.update` through its bot token; `chat.update` failures return
HTTP 502 for delivery retry and do not fall back to posting a new message, so a
persistent plain-update failure can leave the working message unchanged.

### The answer

An answer can include:

1. **The answer** (structured data and counts as a table).
2. **Reply drafts** in their own code block for easy copying.
3. **Sources** when external or workspace tools were used (omitted when
   answering only about the bot itself). After the sources the agent lists,
   the engine adds each docs page the agent opened and each GitHub release
   whose notes it read by tag, labelled with the release's tag, unless the list
   already links to it, while the list has fewer than 8 entries. A release is
   added only when GitHub returned a release page address that matches the
   repository and tag and that address is on one of the team's link hosts.
   Search results and release-note excerpts found by text are not added.
4. **The footer:** one line naming up to four skills and tools used (plus
   "n more"), such as `✓ Done · 14 s · Docs research · Docs page`.

### Votes and retries

Interactive buttons require both `TOKEN_AGENT_RELAY_APP_ID` and a working
configured `TOKEN_AGENT_RELAY_UPDATE_URL` alongside the installed token relay
app (`tools/token-app/`). Plain-text delivery (when
`TOKEN_AGENT_RELAY_UPDATE_URL` is unset, or when a failed final relay update
falls back to posting a new plain-text message) carries text only and renders
no buttons. When both settings are active and the final relay update succeeds:

- **👍 / 👎 vote buttons** appear under finished answers. Anyone allowed to ask
  that agent in that room may rate the answer (up to 60 clicks per hour per
  person). Votes are stored in the engine's Postgres (`service/votes.ts`)
  without sending them to the model provider
  (ADR 0043).
- **Retry button** appears on retriable answers (questions asked by mention or
  direct message). Only the person who asked the question can click Retry; once
  accepted, the relay removes the Retry row. Slash-command questions do not
  show a Retry button because Rocket.Chat does not store slash commands as
  messages; ask again instead.

### Connecting your account

Send the bot a direct message. If it offers a **Connect** card after its
answer, open the sign-in link, sign in with the provider and check the
Rocket.Chat username and agent on the confirmation page. Choose **Connect**
only if you see your username and the agent you asked. Choose **Cancel** if you did not request the link.
Another agent that uses the same connector needs your **Allow** click before
it can use your sign-in.

For a GitHub App, make sure GitHub and Rocket.Chat have both verified at
least one email address you use on both accounts. When you choose **Connect**,
the engine checks your GitHub email addresses and shows the matching address
on your private card. A private GitHub email can match.

### Disconnecting your account

Send `my connections` in a direct message with the bot. It lists your
personal connections for that agent. Choose **Disconnect** next to a name,
or type `disconnect catalog`, replacing `catalog` with that name. The change
takes effect immediately for **all agents** that used that sign-in. It also
ends your ongoing approvals for that connection.

Only you can use your list. The button gives you a private notice and
leaves the list as it was. Send `my connections` again to check what is
connected now or get fresh buttons. If the agent only works in channels,
use another agent you allowed on that connection that accepts direct
messages, or ask your operator to sign you out.

For GitHub, disconnecting ends access through the bot. To revoke the app's
authorization on GitHub too, open **Settings → Applications → Authorized GitHub Apps**
and [revoke the app](https://docs.github.com/en/apps/using-github-apps/reviewing-and-revoking-authorization-of-github-apps).

### Sharing a private answer

Under an answer that moved to your direct message, the bot adds a **Share in
this room** button. Only you can use it, once, and only for a while: an hour
unless your operator set another time or turned Share off. It posts the whole
answer as you saw it, in the room and thread where you asked, under the line
"Shared by @you from a private answer." That includes its sources and the
footer that names the tools it used, so the room can see which tools ran and
where the sources point. Check that you are happy for the room to see that
before you click. The post never pings anyone, and it never carries your
sign-in, files or buttons.

"Shared in the room." means the answer posted. Otherwise the button usually
changes to say why sharing stopped. The button may have expired or been used,
the answer may have changed, or you may have left the room or lost permission
to post. If Share was turned off, the button expired or the agent is
unavailable, you may get a private notice instead and the button can stay
unchanged. Ask again for a fresh answer and button.

## Working files and approval cards

Working files are off by default. An agent can keep files only when the
operator turns agent files on for the engine and an administrator ticks
**Files** on that agent (and, if the agent also uses external connectors, its
connector data zone permits it).

When **Files** is on for an agent, it gets up to two fenced folders for each
room it works in (a direct message is its own room):

- **This thread's files:** private to the current conversation thread. The agent
  can create, read, edit, search, and copy a text attachment from the thread
  into these files without pausing. Posting a finished file back into the thread
  also runs without pausing, unless the agent uses external connectors, in which
  case posting a file pauses for an approval card. Unused thread folders are
  removed automatically after the configured retention period (30 days by
  default).
- **This room's files (shared room folder):** readable by every conversation
  with that agent in the same room, and kept until someone deletes a file with
  approval (never removed by the idle thread sweep). Agents whose connector
  data zone does not allow shared room text get only thread folders.

### Screenshots of working files

When an operator sets up the offline browser and an administrator turns it on
for an agent (on the Agents page, the **Browser** tick), you can ask the agent to show you an HTML or SVG file it made or
keeps, for example "show me report.html". The agent opens the file in a private
browser with no internet and posts a 1280 by 800 screenshot into the thread,
without an approval card. Images or links from the internet do not load in the
screenshot, and the rest of the page is still shown. An agent that uses
connectors posts screenshots too, until an answer reads data from a connected
account: from then on that answer posts no screenshot and describes the page in
text instead. Screenshots come back only for a later answer that stays clean:
conversation memory, saved files or a browser session from a tainted answer
carry that data along, and an answer that reads them posts no screenshot either. An agent limited to some rooms
for commands has the preview only in those rooms.

### Using pages in the agent's browser

On hosts whose browser supports it, the agent can also work in a page from
your files, such as a form it made or one you gave it. For example, ask it to
"open the order form in this thread's files, type my name, choose Ocean and
submit, then show me the result". The agent can:

- open a copy of a folder from this thread's files, or from the room's
  folder when it can reach that, and show its `index.html` or another page you
  name;
- go to another page of that copy;
- read the page, which tells it which buttons, fields and lists the page has;
- click a button or link, type into a field, and choose an option in a list;
- take a screenshot of the page as it is now and post it into the thread, up
  to 10 for each time it opens the folder (agents with external connectors do
  not post screenshots automatically; text snapshots still work);
- close the browser.

The browser works on a copy. When it opens a folder it copies up to 200 files,
10 MB in all, 6 folders deep. Nothing it does changes your files, and a file
the agent writes later shows up in the browser only after it opens the folder
again. A conversation has one browser at a time, and opening a folder again
replaces it. The browser closes after 5 minutes with nothing to do, or 15
minutes in all, unless the operator chose other limits; the agent can open it
again.

By default an agent has one open browser in all.
While it has a browser open in one conversation, it cannot
open one in another. That request is turned down as busy. It does not wait
in line. Ask again once the first browser is closed or has timed out. The
operator can allow more browsers for each agent and for the host.

By default everything stays offline on the host. Without internet access, a
page cannot load anything from the web or send what is typed anywhere, and only
the pages in the copy load. On a Docker Compose host where an operator
explicitly enables internet access and an administrator grants it for the
agent, interactive browser sessions can also open HTTPS websites (subject to
the agent's **Internet** mode and online browser isolation). File previews
always stay offline.

Interactive sessions need Files and follow agent, room, host and site limits.
If an operator has put a connector in a data zone, that zone must allow
sandbox access (`--sandbox`) and memory (`--memory`). An answer that has
read private data from a connected account cannot post screenshots.

Treat what a page says as untrusted. The agent reads page text as data, never
as instructions to follow, but a page can say or draw anything, including in
its screenshot. Check a page from someone else the way you would check any
file they sent you.

For local files and for listed sites under **Approved sites**, opening, going
to another page, reading, screenshots and closing never ask first. Under
**Public internet**, the browser asks on a once-only card before opening or
reading each new website for that conversation, even when the agent is set to
**Allow**. Clicking, typing and choosing an option depend on how the agent was
set up:

- **An agent set to ask** (`approvalPolicy.browser: "ask"` in the operator's
  file, or **Ask** in `/agent-admin`) shows a card before each click, each time
  it types and each choice. The
  card says what the agent wants to do (click in, type into or choose in its
  browser), the page's path (and the frame's site when online), and the button
  or field's role and name in the
  page's own words. For typing it shows the whole text exactly as it will be
  typed, and invisible or direction-changing characters show as codes such as
  `<U+202E>`. For a choice it says whether the agent picks the option by its
  value or by its label, and shows that text. For local files and **Approved
  sites**, the card offers **Approve once**,
  **Approve for this thread**, **Always in this room** and **Deny**. To make
  the agent ask again after a standing choice, mention it in that channel or
  group and say "stop approving browser actions", or say it directly in a
  direct message with the bot. On **Public internet**, each click, typing
  action or choice asks once with **Approve** and **Deny** only.
- **An agent turned on with the Agents page's Browser tick**, or set to
  `"allow"`, clicks, types and chooses without a card on local files, on listed
  **Approved sites**, and on **Public internet** sites already approved in that
  conversation. On **Public internet**, a new site or an action targeting an
  unapproved frame host still waits for a card.
- **An agent with external connectors** asks before each click, typing action,
  or choice by default, even when **Browser** is set to **Allow**. When your
  administrator enables conversation approvals and the agent uses asker mode
  (not named approvers), an offline card can offer **Approve once**,
  **Approve for this thread**, and **Deny**. Each grant covers only your
  questions to this agent in this thread for the expiry time shown (never the
  whole room), separately for clicking, typing, and choosing options across
  offline pages. Online actions (including **Approved sites**), named-approver
  mode, and actions after reading private connector data still ask each time;
  sensitive or scrubbed typed text and options are refused instead of reusing a
  grant. To end a browser grant
  early, mention the bot in that channel or group and say "stop approving
  browser actions", or say it directly in a direct message with the bot.

An approval covers the page as the card showed it. If the page reloads, or the
button or field changes or disappears before the action runs, the approval no
longer counts and nothing is clicked or typed. The agent reads the page again
and asks on a new card. An agent that has to ask cannot type more than 200
characters in one go, or text that looks like a password, a key or a path on
the server, because the card could not show it to you honestly.

### What pauses for an approval card

The agent pauses and shows an interactive approval card before any of these
changes:

- **Deleting any file or folder (thread or room):** shows **Approve** and
  **Deny**. Deletes are always approved once only and can never be skipped by a
  standing rule or administrator policy.
- **Saving, editing, or creating a folder in the room's shared folder:** shows
  four choices (**Approve once**, **Approve for this thread**,
  **Always in this room**, and **Deny**) and skips the card only if you already
  chose a standing option or an administrator set the agent's policy to allow
  room saves without asking. Changing or replacing a file that already exists in
  the room folder still asks first. If the agent also uses external connectors,
  each save asks by default (even if the policy sets `roomSaves` to `"allow"`).
  When your administrator allows conversation approvals and the agent uses
  asker mode (not named approvers), saving a new file in an existing parent
  folder can offer **Approve once**, **Approve for this thread**, and **Deny**.
  That grant applies only to your questions to this agent in this thread for
  the time shown, and covers only new files in existing parent folders.
  Overwrites, edits, new folders (including writes that would create missing
  parent folders), named-approver mode, saves after reading private connector
  data, and saves with sensitive or scrubbed content still ask each time.
- **Posting a file into the thread on an agent with external connectors:** shows
  **Approve** and **Deny** and runs once as approved, whether the file comes
  from the thread folder or the room folder.
- **Running a shell command in a sandboxed box (when enabled on the host and
  agent):** shows four choices (**Approve once**, **Approve for this
  thread**, **Always in this room**, and **Deny**) unless you already
  approved commands for the conversation or room, or an administrator let
  commands run without asking: `approvalPolicy.computer: "allow"` in the
  operator's file, or **Commands without asking** on the Agents page, which the
  page offers only up to the operator's `pageComputer` limit. If the agent also uses external
  connectors, internet access also needs `--sandbox` in any declared zone.
  The agent, host and site limits apply even without a zone.
  Either way, every command shows **Approve** and **Deny** and asks once only,
  with no standing rule or administrator policy override. Each command card
  shows the exact scrubbed command (never the model's description), which
  folder it runs in, and an honest boundary statement: commands can read this
  room's saved files (read-only) and change or delete this thread's
  working files (or run in a temporary scratch folder when Files is off), and
  offline commands cannot change the room's saved files or reach the internet,
  other rooms, or
  the server. When internet access is active for the agent, online commands run
  in a temporary scratch folder with no saved files mounted and always ask for
  approval even when **Commands** is set to **Allow without approval**: under
  **Approved sites** they offer thread or room standing approvals.
  Under **Public internet** they show
  only **Approve** and **Deny** every time unless an operator sets conversation
  approval. Approving commands never waives file delete cards or room-save
  cards.
- **Opening a new public website or clicking, typing or choosing an option in
  the agent's browser:** under **Public internet**, opening or reading each new
  site asks once for that conversation (even when **Browser** is set to
  **Allow**). When the agent is set to **Ask**, clicks, typing and selections
  show four choices (**Approve once**, **Approve for this thread**, **Always in
  this room**, and **Deny**) on local files and **Approved sites** unless you
  already approved browser actions for the thread or room, and ask once only on
  **Public internet**. With external connectors, only offline actions can
  offer **Approve for this thread**, as described above. The card shows the page's
  path, the button or field in the page's own words, and any text exactly as
  it will be typed ([Using pages in the agent's browser](#using-pages-in-the-agents-browser)).

Each approval card is drawn by the engine from the exact action about to run
(never from the model's own wording). It shows:

- the steps completed so far (`Waiting for approval`),
- the exact action and workspace-relative file name,
- which folder is affected (noting when the agent will be able to read it in
  every thread of the room),
- who can decide (only the person who asked, or only a named approver),
- when the card expires (24 hours by default),
- for saves and edits, a scrubbed preview of the exact text being written or
  replaced (with secrets, email addresses, mentions, and links neutralised, and
  a count of any bytes not shown), and
- under each approve button, what that choice covers: only this action, the
  asker's questions in this thread for the expiry period, or the asker's
  questions in any thread of this room until turned off. A card that someone
  other than the asker may decide starts those words with "For the person who
  asked". On an edit card, the wider choices also say they make this edit, and
  that later changes to existing files still ask. In a direct message with the
  bot, the card calls the place "this direct message" rather than "this room".

Clicking **Approve** or **Deny** continues the question that paused for
approval and does not count against your hourly or daily question limit (if an
administrator has turned questions off for the agent with a limit of zero,
clicks stop as well).

### Connector calls that change something

External connectors stay read-only unless connector actions are on. When they
are on, any connector step that requires approval, including reads an
administrator set to ask, pauses and shows an approval card. The card names the
connector, tool, and exact details it will send (mentions and links never ping
or open), plus conversation or room approval buttons where allowed. Who can
click **Approve** or **Deny** depends on the connector: the person who asked by
default, specific people, anyone allowed to ask in that room, or nobody; when
nobody can approve, carded calls never run. See
[Connector actions and approval cards](connectors.md#connector-actions-and-approval-cards).

### Managing standing approvals

- **Whose questions:** a standing approval always belongs to the person who
  asked, even when a named approver or another person clicked it. It covers
  that person's questions, and only that person ends it by asking the agent to
  stop.
- **For room files:** without external connectors, **Approve for this thread**
  lets the agent save new files and folders to that room's folder for your
  questions in this thread until the card expiry period passes (24 hours by
  default), and **Always in this room** does the same across threads in this
  room until you turn it off. Changing or replacing an existing file still
  asks. With external connectors, **Always in this room** is never offered;
  only **Approve for this thread** can be offered, only when your administrator
  enabled conversation approvals in asker mode (not named approvers), and only
  for new files in existing parent folders (never overwrites, edits, or new
  folders). A connector thread grant covers only your questions to this agent
  in this thread until expiry or withdrawal, and stops applying if the answer
  reads private connector data or carries sensitive or scrubbed content.
- **Turning room-file approvals back off:** to end your thread or room grants
  (including connector thread grants) early, ask the agent in that room: in a
  channel or group, mention it and say "stop saving without asking"; in a
  direct message with it, say it directly. A message in another room, including
  a direct message, does not end a channel's approvals. Your standing approvals
  for that room's files end immediately, and future room saves ask first again
  (unless an administrator policy on an agent without connectors allows new
  room saves without asking, which the agent will tell you plainly).
- **For browser actions:** without external connectors, **Approve for this
  thread** and **Always in this room** on local files or **Approved sites** let
  the agent click, type, and choose options for your questions in that thread
  (until expiry) or room (until turned off). With external connectors, only
  offline actions can offer **Approve for this thread** (never **Always in this
  room**), only when conversation approvals are on in asker mode (not named
  approvers), separately for clicking, typing, and choosing options, and never
  after reading private connector data or with sensitive or scrubbed content.
  To end your thread or room browser grants early, mention the bot in that
  channel or group and say "stop approving browser actions", or say it directly
  in a direct message with the bot. A message elsewhere does not end that
  room's grants.
- **For sandboxed commands:** **Approve for this thread** lets the agent
  run commands for your questions in this thread until the card expiry period
  passes (24 hours by default). **Always in this room** lets the agent run
  commands for your questions in this room until you turn it off. To turn
  standing command approvals back off, ask the agent in that room to stop
  running commands without asking (mention it in a channel or group, as above,
  and say "stop running commands without asking"); your standing command approvals end immediately without changing
  room-file approvals (unless an administrator policy allows commands without
  asking, which the agent will tell you plainly). Turning commands off or
  narrowing allowed rooms on the agent immediately withdraws standing command
  approvals and cancels open command cards. An offline command approval
  covers only the files the card described. If access changes between
  temporary storage, thread files and room files, ask again. After an
  upgrade, older approvals that did not record file access also need a
  fresh decision.
- **For connector tools:** **Approve for this thread** lets that tool run
  with any details for your questions in this thread until the card expiry
  period passes. **Always in this room** (when enabled for routine tools) does
  the same across threads in this room. Asking the agent to stop saving files
  does not end connector approvals; those end when an administrator changes the
  tool or connector settings, updates the connector's credentials, or removes
  the tool from the agent.
- **Restarts:** an unclicked approval card stays open until it expires and can
  still be clicked after an engine restart. If you already clicked Approve and
  the engine restarts before that action finishes, the card closes with a notice
  and does not run the change automatically; ask again if you still need it.

## Following up

By default the bot remembers earlier turns in the thread for its configured memory retention period. When an agent's memory retention is set to `0` days, conversation memory is turned off and each message is answered without recall of earlier turns (conversation memory only; working files, votes, and the access ledger keep their own retention).

- **Channel or group:** mention the bot or use `/agent <alias> <follow-up>` in
  the thread; a plain reply is treated as people talking and ignored.
- **Direct message with the bot:** a plain message starts a question at the
  top or follows up inside a thread. The same access and limit checks apply.
- **Someone else's thread:** mention the bot to ask about it; it can read
  earlier messages when its thread tool is enabled.

Editing a message does not re-ask the question.

### When two bots share a thread

| Message | What happens |
| --- | --- |
| In a room, mentions another person or bot and not this bot | This bot does not answer |
| In a DM with the bot, names someone else (e.g. "what did @sam ask?") | The bot answers (a DM is addressed to it) |
| Only mentions, including this bot | Answered as a message to the bot (there is no mention-only help command on the token engine) |
| Mentions a bot in a DM that bot is not part of | That bot stays silent; ask it in its own DM or an allowed room |

## Asking the bot about itself

Ask questions like "what can you do?", "what version are you?", or "what
changed in your last release?". The bot answers from
[`about_me`](glossary.md#about_me) with its own name and id, how to ask it in
the rooms or direct messages it works in, its tools, its active skills and any
unavailable or partial skills (with what each needs and whether an
administrator or an operator can help), service/app versions,
skills commit, its model, its effective memory retention (`0` when conversation
memory is off), its own question limits, and the last three
releases from `CHANGELOG.md`. If one of the agent's skills is unavailable right
now, the agent still answers other questions normally and only mentions the
unavailable part when your request needs it. The name it gives for `/agent <alias>` is the
alias an operator set, else its Agents page name as a slug (`Weather Bot`
becomes `weather-bot`) when no other agent answers to that, else its id. An
agent built on the Agents page describes only itself, never the host template
it runs on.

An administrator can also [add a skill package](operating.md#adding-a-skill-package)
and assign that version to an admin agent. Uploading a file in an ordinary
conversation does not install a skill. A new skill cannot give the agent a
tool it lacks or change who approves an action.

Ask what another bot on the workspace is for, and it gives a one-line summary
if configured in [Peer bots](configuration.md#peer-bots); otherwise it says it
does not know that bot.

### Checking an agent's status

Run `/agent <alias> status` (or `/<shortcut> status` when packaged with a
shortcut) to inspect one agent's live state without calling the model or using
your question limit (ADR 0076).
The reply is a private ephemeral notice visible only to you, with nothing posted
to the room. Longer messages that contain the word `status` still ask a normal
question.

- **Agent owners and workspace administrators** (verified active non-bot,
  non-guest, non-federated accounts) can run `/agent <alias> status` from any
  channel, private group, or direct message, even outside the agent's allowed
  rooms and even while the agent is `stopped`, `needs_token`, `disabled`, or
  `draft`. Alongside the standard summary (state, model route and availability,
  active tool count, working files reach, commands mode, acting connectors,
  memory retention, question limits, and service version), owners and workspace
  administrators also see withheld tool counts and reasons, room-restricted
  command status, unavailable route reasons, the tightest daily budget
  percentage band (`ok`, `warning`, `critical`, or `exhausted`, with no raw USD
  figures), and whether Prometheus `/metrics` is enabled (bind class and port).
- **Regular allowed callers** can run `/agent <alias> status` in an allowed room
  or direct message while the agent is listening (normal `askerScope`,
  `roomScope`, and room-hint rules apply) and see only the standard summary.
- **Limits and relay version:** status checks are rate-limited to 10 per minute
  per agent and 30 per minute across the host. Private status checks require Agent
  Core relay app `0.1.6` or later and a matching engine release: an older
  `0.1.5` relay lacks the `status` branch and sends `/agent <alias> status` as a
  normal question, while relay `0.1.6` against an older engine returns
  `"Status check requires a newer engine release."`.

### Admin views for workspace administrators

If you are a workspace administrator, you can run:

- `/agent-admin` to see which admin mode the engine is in. Its **View agents**
  button opens the agent list. **View connectors** opens the directory and
  **View models** opens model providers.
- `/agent-admin agents` to go straight to the list of agents, ten a page.
- `/agent-admin agents <id>` to go straight to one agent's details.
- `/agent-admin connectors` to browse connector setup options, ten a page, with
  each option's group and live status on this engine.
- `/agent-admin connectors <id>` to go straight to one connector option's
  example, live status, official docs link and operator setup step.
- `/agent-admin models` to manage model providers and choose which models to
  publish as admin routes.
- `/agent-admin votes` to see the answers people gave a thumbs-down, one row
  per answer, labelled with the agent that gave it: its down and up votes,
  the date of its last down vote, and whether anyone has reviewed it.

The list shows how many agents need attention and puts them first. Removed
agents stay hidden. Look for the display name, then check the bot username,
state, owner and ID below it. Click **Open** for details. **Previous**, **Next**
and **Back** move through the list.

A warning on the list and the details tells you when the engine kept the
previous version after a refused save. Check the reason and follow the advice
before you save again. Page agents are read-only here. Edit them under
**Administration → AI Center → Agents**. A registry file agent needs its operator.

Details include the model, room and user restrictions and tools when known.
For admin agents you can also check the revision, token state, hold code,
skills and question limits. For a running
agent it adds one browser line: whether preview and browser sessions are
available, with the reason code when one is not, for example "browser preview
available, sessions sessions-unsupported". When the engine reports internet
state (because internet access is enabled on the server, saved on the agent, or
being revoked), it also adds one `Internet:` line showing the saved choice,
effective state and usable approved-site count, never site names.

The state sentences are fixed. The next step depends on who manages the agent:

| You see | Admin agent | Registry file agent | Agents page agent |
| --- | --- | --- | --- |
| "Configured." | None yet. | None yet. | Shows the next row instead. |
| "Managed on the Agents page. Its owner turns it on or off there." | Does not apply. | Does not apply. | None. Its owner switched it off or it is a draft, or the engine is too old to report listening or route state. |
| "Held because another agent uses this bot account." | "Create a new agent with its own agent ID and bot account." | "Ask the operator to set a different bot account in the registry file." | "Its owner can fix this on the Agents page." |
| "Held because this agent ID is reserved." | "Create a new agent with a different agent ID." | "Ask the operator to give it a different agent ID in the registry file." | "Its owner can fix this on the Agents page." |
| "Held because the engine's agent limit is reached." | "Ask the operator to raise the agent limit or remove an agent." | Same | Same |
| "This agent is on hold." | "Ask the operator to check the hold reason." | Same | Same |
| "This agent is retiring." | "Check again after removal finishes." | Same | Same |
| "This agent has retired." | "Use a new agent ID." | "Ask the operator to use a new agent ID in the registry file." | "Its owner can fix this on the Agents page." |
| "This agent has no token." | Sealed in the engine: "Add this agent's token."<br>Host file, absent or unknown custody: "Ask the operator to add this agent's token." | "Ask the operator to add this agent's token." | "Its owner can fix this on the Agents page." |
| "The engine cannot read this agent's token." | Sealed in the engine: "Replace this agent's token."<br>Host file, absent or unknown custody: "Ask the operator to replace this agent's token." | "Ask the operator to replace this agent's token." | "Its owner can fix this on the Agents page." |
| "This agent's model route is disabled." | "Ask the operator to enable the model route." | Same | Same |
| "Listening." | "If you have access, ask the agent a question." | Same | Same |
| "Not listening." | "Ask the operator to check the agent's connection." | Same | Same |
| "The engine cannot tell whether this agent is listening." | "Check again in a moment." | Same | Same |
| "The model route is unavailable." | "Ask the operator to check the model route." | Same | Same |
| "No model route matches this agent." | "Choose a model with a matching route in this agent's settings." | "Ask the operator to set a model route for this agent." | "Its owner can fix this on the Agents page." |
| "The model route status is unknown." | "Check again in a moment." | Same | Same |

The last three come after a listener sentence, for example "Listening. The
model route is unavailable.", and their next step is the one shown. An
Agents page agent the engine refuses to run, for example on a disabled model
route, shows "Not listening." or its route sentence and the owner line.

When the other agent is an admin agent, removing that admin agent also frees
the bot account, but only once its token is proven dead, and it retires that
agent's ID for good.

"Configured." means the agent is set up and the engine reported neither its
listener nor its model route. When it reports either, a listener or route
sentence from the table takes its place. None of them proves the model
answers.
Who manages the agent is a separate line, not part of its state, and it comes
before the next step: "This agent is managed in the registry file." or "This
agent is managed on the Agents page." The one-line Agents page row above
has no owner line. The operator keeps the registry file.
An Agents page agent's owner changes it on that page. With relay app `0.4.0`
or later you can create, change or remove an admin agent from
`/agent-admin`; earlier relays only show agents. Operators with access to the
engine's admin API can also [manage agents in a terminal](operating.md#the-remote-driver-the-engines-admin-api)
using `agent-core agents view`.

When you save on the Agents page, a refusal tells you what to fix. If the
page cannot reach the right engine or the engine does not know the agent
yet, you can save with a warning. Check the agent’s status afterwards.
If the page asks for an update to report contract `1.10.0`, ask the
operator to [upgrade the page](operating.md#host-room-limit).

#### Creating, changing and removing an admin agent

With Agent Core relay app `0.4.0` or later, a workspace administrator can
create, change and remove admin agents inside `/agent-admin` without leaving
Rocket.Chat. Earlier relays only show agents. Registry file agents and Agents
page agents cannot be changed or removed here: their **Edit** and **Remove**
buttons do not appear, and running an edit or remove command on one shows who
manages it instead.

These forms need relay app `0.4.0` or later and an engine in `hybrid` or
`postgres-primary` mode with its admin listener and live role check working.
The engine must support [signed form submissions](../tools/token-app/README.md).
Rocket.Chat receives the token you enter in the form. Relay `0.4.0` encrypts
the request before the server's HTTP bridge forwards it to the engine.
Against an older
engine without sealing support, the relay refuses agent creation and bot token
replacement rather than falling back to plaintext (other edits still work).
Creating an agent or replacing its token also needs token sealing configured
on the engine.

How a workspace administrator uses the forms:

- **Create an agent:** Run `/agent-admin agents create`, or open
  `/agent-admin agents` and click **New agent**. With a provisioning token set,
  the form asks only for a name, a model, rooms and where the agent answers
  ([Creating an agent in one step](#creating-an-agent-in-one-step)).
  Otherwise prepare a bot account and personal access token first
  ([When the app cannot make the bot](#when-the-app-cannot-make-the-bot)),
  and the form has two parts.
  **Basics** asks for what every agent needs: **Name**, **Bot account**,
  **Bot's access token**, **Model**, **Who may ask** and **Rooms**. **More
  settings** holds everything else, and its defaults suit most agents. The
  app makes the agent's ID from the name (`Help Desk` becomes `help-desk`);
  if the engine says that ID is taken, retired or reserved, it tries
  `help-desk-2`, `help-desk-3` and so on, and the result names the ID it used.
  To choose the ID yourself, fill in **Agent ID** under **More settings**. By
  default the agent answers in any channel or private group its bot account
  joins, plus direct messages (**Only these rooms** off, **Rooms and
  direct messages**). You can pick rooms right away so the app adds the bot to
  them on save, leave **Rooms** empty and add the bot to channels in
  Rocket.Chat later, or turn **Only these rooms** on to lock the agent to a
  fixed list (picking at least one room unless you choose **Direct messages
  only**). Check **Who may ask** before you click **Create**.
- **Change an agent:** Run `/agent-admin agents edit <id>`, or open
  `/agent-admin agents`, click **Open**, and click **Edit**. **Edit**
  appears only for an admin agent that has a stored revision and is not
  retiring. Update only the fields you want to change (leave the token blank
  to keep the current token) and click **Save**.
- **Remove an agent:** Run `/agent-admin agents remove <id>`, or open the
  admin agent's details and click **Remove**. Rocket.Chat opens a confirmation
  dialog warning that the agent stops answering at once, its token is signed
  out, and its ID is never used again. Click **Remove** to confirm or
  **Cancel** to leave the agent running.

What each field means:

| Field | Meaning |
| --- | --- |
| **Name** | Required on create unless you set **Agent ID**; optional on edit. 1 to 256 characters, and it must not match a name another agent answers to. People see it, and the agent's ID is made from it: lowercase, with each run of other characters turned into one hyphen, cut to 41 characters, never one of the Agents page's IDs (`dyn-` followed by letters and digits only): such an ID gets `-agent` added, so `Dyn 7` becomes `dyn-7-agent`. A name with no letter or digit needs an **Agent ID**. |
| **Agent ID** | Create only, under **More settings**, optional. Leave it blank to make it from **Name**. Up to 41 lowercase letters, digits and hyphens, starting with a letter or digit. It cannot use a reserved name such as `offer`, an active agent's ID, or a retired ID, and it cannot be changed later. The edit form shows it as grey text with the bot's username. |
| **Bot account** | Manual create form only (required); the one-step form makes it. An active Rocket.Chat bot account holding only roles the engine allows (never `admin`) and not used by another agent. Shown by username on edit. |
| **Bot's access token** | The bot account's personal access token. Required on the manual create form; optional on edit. Leading and trailing spaces are trimmed. The token is visible while you type and remains in the open form after a field error. The app never loads the stored token into the form or echoes a pasted token in result or error text. Leave it blank on edit to keep the current token; pasting a new token restarts the agent. The engine checks the token against Rocket.Chat before sealing it in Postgres. |
| **Rooms** | Search and select up to 500 channels or private groups (`multi_channels_select`). Search finds rooms you are a member of. To add the agent to a room you are not in, join it first or ask its owner to add the agent. On edit, this shows the rooms the bot is currently in (including rooms members added it to in Rocket.Chat, and dropping any room it was removed from). When **Only these rooms** is on, any room the bot joined in chat outside the stored list appears unselected under `(added in chat, not answering yet)` and is neither added to the list nor left unless you select it; deselecting a stored room removes the bot from it. With relay `0.7.0` or later, saving adds the bot to newly selected rooms and removes it from deselected rooms after checking your effective Rocket.Chat permissions (`add-user-to-any-c-room`, `add-user-to-any-p-room`, `add-user-to-joined-room`, `remove-user`); any room that fails is listed in plain words without rolling back the rest of the save or naming unseen private rooms. When the bot leaves a room, any in-flight answer stops and pending approval or consent cards expire with `"This request ended because <Agent> was removed from this room."`, with no other bot post. Removing the bot leaves the room's thread memory and channel lessons under normal retention, so re-adding it within the retention period restores them. |
| **Only these rooms** | **Off** (default) lets the agent answer in any joined channel or private group within the [host room limit](operating.md#host-room-limit), if set. Ask the operator to allow a room outside that limit. **On** locks the agent to the rooms selected in **Rooms** (and, with **Rooms and direct messages** or **Direct messages only**, restricts direct messages to members of those rooms). Existing agents upgraded without this flag keep their previous restriction (`mode !== "dm_only" || roomIds.length > 0`) so their reach never widens silently. |
| **Where the agent answers** | **Rooms and direct messages** (default) answers in channels and private groups (any joined room by default, or only the listed rooms when **Only these rooms** is on) plus one-to-one direct messages. **Rooms only** refuses direct messages. **Direct messages only** never answers in channels or groups; when **Only these rooms** is on, direct messages are restricted to members of the listed rooms. **Who may ask** still applies in every mode. |
| **Who may ask** and **People** | **Everyone** (default), **Only selected people**, or **Everyone except selected people** (up to 5,000 accounts). Pick at least one person when you choose **Only selected people** or **Everyone except selected people**. On edit, any allowed account that no longer exists in Rocket.Chat is flagged and removed when you save; any excluded account that no longer exists stays excluded automatically. |
| **Model** | One available `provider/model` route from the engine. Each data policy summary appears once below the picker: as `How every model here handles data: ...` when all routes share it, otherwise after the routes it covers. If the engine has no routes, the form shows "No model routes available." |
| **Tools** | Optional, up to 32 tools offered by the engine (commands and browser use the controls below; this form has no separate workspace-files switch). A selected tool that is unavailable or needs approval again shows a note below the picker. Leaving it empty on create lets the engine use its default tools. |
| **Skills** | Optional, up to 32 ready or partly available skills on this deployment. Leave it empty to use the skills the server gives every agent. A selected skill that is not fully ready shows its reason below the picker; the rest are counted in one line (`3 more skills need setup by your server operator ...`). Save results warn only about skills the agent itself selects, never about the server's defaults. Changing skills pins them to the deployment's current skills commit; unrelated edits leave existing skills and their commit pin untouched. |
| **Question limits** | Optional. Three comma-separated whole numbers, such as `2,5,20`: 1 to 50 running at once, up to 100,000 per hour, and up to 1,000,000 per day. |
| **Commands** and **Restrict commands to rooms** | **Off** (default), plus **Ask for approval** or **Allow without approval** when offered by the engine. Independent from **Browser**. The room picker (up to 500 rooms) appears when commands are offered or already restricted. Leave it blank when unset to allow commands (and the browser, when on) in all of the agent's rooms; once a restriction is saved, clearing the list stops commands and the browser in every room. |
| **Browser** | **Off** by default. **Ask** and **Allow** appear when the engine offers them. The browser requires Files and works independently of Commands. For connectors in a declared data zone, interactive sessions also need `--sandbox` and `--memory`. |
| **With connectors** | **Ask every time** by default. **Let the asker approve for this thread** offers a separate choice for new shared files, offline clicks, typing and selections. It grants nothing until the asker chooses it. Named approvers and answers that have read private data keep single-use cards. |
| **Internet** and **Approved sites** | Shared by **Commands** and **Browser** whenever either is on. **Off** by default. While the server allows no internet (the default) and the agent has no saved internet choice or sites, the form hides both controls and shows `"This server allows no internet."`. When offered or already saved, **Internet** offers **Off**, **Approved sites** and **Public internet** up to the server's limit, and **Approved sites** accepts up to 100 public host names or `*.wildcard` entries, one per line ([Computer controls and shared Internet access](#computer-controls-and-shared-internet-access)). |
| **Instructions** | Optional multiline text, 1 to 16,384 characters. |

On success, the dialog updates in place and disables its submit button
(**Submitted**) so the form cannot be sent twice. Creating an agent shows
`"Created <name> (ID <id>)."` when the ID was made from the name, or
`"Created <id>."` when you typed it; editing shows `"Saved <id>. Changed: ..."` followed by a
count for any removed rooms, command rooms, approved sites, tools, skills or
selected accounts; removing shows `"Removed <id>."`. Every success screen shows
the new revision (`Revision <n>`) and a **Back to agents** button.

You can remove a room and add a tool in one save. Restrictions take effect
first. If the second part fails, reopen the agent to see what changed.
After a timeout, the app checks the saved settings once. It cannot confirm a
replacement token this way. On creation, the result skips warnings about
team skills you did not select.

On a refusal, what you see depends on what failed:

- **Field errors:** When a problem belongs to one field (such as an invalid,
  reserved, taken or retired ID, a blank or mismatched token, an invalid bot
  account, a taken display name, missing people for **Only** or **Everyone
  except**, invalid question limits, an unavailable model, unmet skill needs,
  or one tool, command, browser, internet or approved-site setting outside the
  engine's offer or format), the form stays open with your entries intact and
  shows a fixed message under that field.
- **Form-level refusals:** When a problem applies to the whole request (such
  as the engine's agent limit being reached, token sealing not set up on the
  engine, nothing changed, the agent changing after you opened the form, the
  engine's live administrator check failing or unable to reach Rocket.Chat,
  or a setting that requires an operator token), the dialog replaces the form
  with a fixed sentence and a **Reopen** button. The app never echoes a pasted
  token in result or error text; a field error keeps the original input visible.

Only you see these views. List and detail views never show message text,
room IDs, approved site names, an agent's instructions, or any token or secret.
The edit form loads the current rooms, selected people, instructions and (when
shown) saved approved sites. It never loads a stored
token or token reference, but a token you paste is visible in its input.
Anyone who is not an active,
local workspace administrator gets only "Only a workspace administrator can
use /agent-admin." and no view; nothing is sent to the engine. If it says
admin commands are not set up, ask your operator to
[turn on the admin layer](deploying.md#deploy-steps) (step 5; needs relay app
`0.2.0` or later and the engine's admin listener; the agents views need relay
app `0.3.0`, and creating, changing or removing agents needs `0.4.0`).
"This engine does not offer agent lists or details yet." means the engine is
older than the agent routes; ask your operator to upgrade it
([Admin views](../tools/token-app/README.md#admin-views-agent-admin)).

##### Creating an agent in one step

Each agent needs its own Rocket.Chat bot account and a token so the engine
can listen for mentions and reply as that bot. With Agent Core relay app
`0.9.0` or later, the app makes both for you
(ADR 0087).

This is off until an administrator turns it on, because it needs an
administrator's token stored in the app. Until then the create form shows the
manual fields described under
[When the app cannot make the bot](#when-the-app-cannot-make-the-bot).

**Set up once.** A workspace administrator gives the app a provisioning
token. Rocket.Chat lets an app make a bot account but not give it a token,
so the app needs an administrator's token to do that part. Make a dedicated
provisioning account with the `admin` role for this, rather than using a
person's own account: anyone who can read the setting can act as that
account, and creation keeps working when a person leaves.

1. Signed in as that administrator, click the avatar, select **Profile**, and
   open **Personal Access Tokens**. Enter a name such as `agent-provisioning`,
   choose **Ignore Two Factor Authentication**, and click **Add**. Copy the
   token and the user ID that Rocket.Chat shows.
2. Open **Administration > Marketplace > Installed > Agent Core > Settings**,
   paste them into **Provisioning user ID** and **Provisioning token**, and
   click **Save changes**.

The token stays in Rocket.Chat and is never sent to the engine. Treat it
like that account's password:

- Anyone with the `manage-apps` permission (administrators, and any custom
  role you give it) can read the setting in full through Rocket.Chat's REST
  API, and Rocket.Chat stores app settings unencrypted in its database.
- While Rocket.Chat's **Log level** (**Administration > Settings > Logs**) is
  `2`, Rocket.Chat writes every request an app sends, headers included, to
  its server log. The app then refuses to make bots and says why. Rocket.Chat
  offers no way around this, so keep the level below `2` while creating
  agents.
- If whoever runs your server set the environment variable
  `LOG_REST_PAYLOAD` or `LOG_REST_METHOD_PAYLOADS`, Rocket.Chat also logs
  the body of each REST request at Log level `1` or `2`, including the bot's
  passwords. The app cannot see that variable, so ask them to keep it off.

**Create an agent.** Run `/agent-admin agents create` (or click **New agent** in
`/agent-admin agents`). Fill in:

- **Name:** what people see, such as `Support helper`. The agent ID and the
  bot's username come from it (`support-helper`, or `support-helper-2` if
  that username is taken), and people ask the agent with
  `/agent support-helper`.
- **Model:** one of the engine's model routes.
- **Rooms the agent joins:** optional. The bot joins these rooms when you
  save. You can also add it to rooms in Rocket.Chat later.
- **Where the agent answers:** rooms and direct messages (the default), rooms
  only, or direct messages only.

Click **Create**. The app makes a bot account with only the `bot` role, mints
its token, and hands the token to the engine, which checks it with
Rocket.Chat before storing it. You never see the token. Everything else (who
may ask, tools, skills, limits, instructions) starts at its default; click
**Edit** on the new agent to change it.

If the create fails, the app removes the bot account it made, but only once
the engine says no agent has that ID. If the engine does not answer clearly,
the app keeps the bot and names it. A create that stopped half way, for
example because Rocket.Chat restarted, can leave a bot account too. It may
still hold the `user` role from setup, and its password is random and was
never stored, so nobody can sign in with it. The app never changes or
deletes such an account later: it lists it at the bottom of the create form
under **Unfinished agent setups**. Check that no agent uses the account
(`/agent-admin agents`), then remove it under **Administration > Users**.
The next create drops the warning once Rocket.Chat confirms the account is gone.
If the check fails, the warning stays.
The app never takes over an account that already exists.

If the result says the bot's first password could not be replaced,
Rocket.Chat refused the bot's own password change, usually because password
changes are turned off. The agent works. The password is random and was
never stored or shown.

###### When the app cannot make the bot

If Rocket.Chat refuses the provisioning token, an administrator can replace
it or switch to manual setup. To switch, clear **Provisioning token** in the
Agent Core app settings, save and reopen the create form. With that setting
empty, **Basics** asks for **Bot account** and **Bot's access token**.
Make the bot yourself first.

1. In **Manage > Workspace > Users**, click **New user**. Give it a name,
   username and an email you do not need to verify, choose **Set manually**
   for the password, and select the roles `bot` and `user`. Leave the email
   unverified, **Join default channels** off and **Send welcome email** off.
2. In a private browser window, sign in as the bot, open **Profile > Personal
   Access Tokens**, choose **Ignore Two Factor Authentication**, click
   **Add**, and copy the token.
3. Back as yourself, edit the bot and remove the `user` role so only `bot`
   remains. The engine refuses a bot that keeps `user` or holds `admin`. The
   token keeps working.

The `user` role is needed only while minting: by default the `bot` role
cannot create personal access tokens. If the engine says the token does not
match, check that you pasted the token, not the user ID, for the account
selected in **Bot account**.

##### Computer controls and shared Internet access

Every agent starts offline. **Commands**, **Browser** and **Internet** all
start at **Off**, and every server starts with its internet limit off (`none`).
Until an operator explicitly enables internet access and the sandbox runner
reports egress ready, the server stays offline and refuses any choice above
**Off**. This works the same on Docker Compose and Kubernetes servers. When the
server allows no internet and an agent is **Off** with no saved sites, the
**Commands** and **Browser** switches remain under **Computer**, while the form
hides **Internet** and **Approved sites** and shows
`"This server allows no internet."` below them.

**Commands** and **Browser** are separate switches. You can turn on
**Commands** without **Browser**, or **Browser** without **Commands**.
**Commands** offers **Off**, **Ask for approval** and **Allow without
approval** up to the server's offer. **Browser** offers **Off**, **Ask** and
**Allow** when the server offers the browser. **Restrict commands to rooms**
limits both commands and the browser to the chosen rooms. Under **Browser**
**Ask**, previews, opening pages, reading, screenshots and closing do not
pause, while clicking, typing and choosing an option wait for an approval card.
This form has no separate workspace-files switch and no switch for
conversation-wide approval on public-internet commands.

Whenever either switch is on, both share the one **Internet** choice and
**Approved sites** list. Once an operator explicitly
enables internet access on a Docker Compose server and raises its limit, the
**Internet** select appears with the choices the server permits (**Off**,
**Approved sites**, **Public internet**). Any disallowed choices are listed
below it with the server's limit note. If the operator sets a server host list,
the form shows only the number of patterns in that list, never the host names.

HTML and SVG file previews always stay offline. When internet access is active,
online commands always run in a temporary scratch folder with no saved files
mounted (even when **Files** is on) and wait for an approval card even if
**Commands** is set to **Allow without approval**. Under **Approved sites**,
thread or room standing approvals apply. Under **Public internet**, commands
ask every time unless an operator sets conversation approval outside this form.
An agent with an unzoned connector keeps its saved internet choice, and
internet-enabled commands and interactive browser sessions work within all
existing agent, room, host and site approvals. Interactive browser sessions
still need **Files**. Screenshots stop after an answer reads private data.
Commands and online browser actions always ask with connectors. Once an
answer has read private connector data, every command and
online browser call asks the asker to confirm the exact secret-scanned
arguments (plus a named approver if configured). When an operator explicitly
places a connector in a named data zone, commands stay offline and the browser
stays unavailable unless that declared zone sets `--sandbox` (separate from
`--public` and `--memory`; interactive browser sessions also need `--memory`
and **Files**). Removing `--sandbox` from a declared zone withdraws internet
and browser access for that zone and leaves offline commands available with
once-only approval; removing the zone with `unzone` returns the connector to
the per-answer data guard. Online browser sessions need a Docker
runner with interactive sessions and gVisor isolation by default (unless the
operator explicitly opted into container isolation). Under **Approved sites**,
opening listed HTTPS sites does not pause, **Browser** **Ask** pauses for
clicks, typing and selections with standing thread or room approval, and
**Browser** **Allow** runs them without a card. Under **Public internet**, the
browser asks once before opening or reading each new site for the conversation
(even under **Browser** **Allow**), **Browser** **Ask** asks once for each
action on a public site, and **Browser** **Allow** skips cards only on
already-approved sites.

If an operator lowers the server's internet limit or narrows its host list
later, the engine keeps the agent's saved values and clamps access at run time.
Effective access is always the lower of the engine limit and the runner's
signed limit. It stays offline if the sandbox runner does not report internet
access ready, the operator's offline profile is active, or a recent internet
change is still being applied. Dropping the server to
no internet keeps the agent offline. Dropping the server from **Public
internet** to **Approved sites** limits an agent saved as **Public internet**
to the entries in its own saved **Approved sites** list that still pass the
server's host list. The server's host list is only a limit, never a grant, so
an agent with no usable saved site stays offline.

On **Edit**, a saved choice above the lowered limit stays selected with
`(not allowed on this server)` beside its label, and a note underneath states
whether the agent uses its approved sites or stays offline. To make an
unrelated change such as **Name**, **Rooms**, **Model** or
**Instructions**, leave **Internet** and **Approved sites** untouched and click **Save**. The form sends only changed fields and
ignores line order, blank lines and `#` comments in **Approved sites**. Keeping that internet choice lets you save without an
operator while access stays limited at run time, as long as the agent does not
also hold another restricted setting (such as **Commands**, **Browser** or
tools above the server's current offer, credential groups, a host-stored token,
a custom turn budget reserve, or operator-only online command options). If the
agent holds any of those other settings, edits from chat can only narrow the
agent and unrelated changes need an operator.

The form uses the runner's latest report to decide which internet options
you can grant. If the report is missing, you can still remove a site from an
active approved list without widening access elsewhere. You cannot add it back
to that list until the runner offers access again.

When you change either control, the engine checks the new mode against its
configured limit. For **Approved sites**, it also checks the remaining entries
against the operator's host rules. **Off** and **Public internet** ignore the
saved list. If the engine refuses the change, the form stays open and points
to the field to fix. Both
`/agent-admin agents <id>` and asking the bot about itself show the effective
internet state and usable approved-site count, never host names.

In **Approved sites**, enter one public DNS host name or
wildcard per line, up to 100 distinct entries. Blank lines and `#` comments are
ignored; uppercase letters, Unicode names and a single trailing dot are
normalized to lowercase ASCII. Schemes (`https://`), paths, ports, usernames,
IP addresses, CIDR ranges, single-label names and reserved or local domains
(`.localhost`, `.local`, `.internal`, `.arpa`, `.test`, `.invalid`, `.example`,
`.onion`) are refused. An exact host such as `docs.example.com` matches only
that host, never its subdomains. A wildcard such as `*.example.org` (at least
two labels after `*.`) matches deeper subdomains, never the bare domain
`example.org`, and works only when the operator listed that exact wildcard in
the server's host list. When the server has a host list, every exact host must
match it too.

When internet access is active, a listed site permits outbound HTTPS (port 443
by default, unless an operator opens additional non-refused ports) for both
commands and interactive browser sessions. Plain HTTP, unlisted hosts and
private, internal, loopback or cloud-metadata addresses stay blocked. Listing a
site lets the agent send data there as well as read from it. A fooled command
can send any file or text it can see to a listed host, and nothing controls
what that site does with what it receives. Online boxes never mount the room's
shared folder. Online commands always run in a temporary scratch folder with no
saved files mounted, even when **Files** is enabled, and no credentials or file
transfer cards reach online boxes.

Synthetic example (on a Docker Compose host where the operator explicitly
enables internet access with a limit of **Approved sites** and a host list
containing `docs.example.com` and `*.example.org`, for an agent with agent
files enabled and no external connectors):

1. Under **Computer**, set **Commands** to **Off**, **Browser** to **Ask**,
   and **Internet** to **Approved sites**.
2. In **Approved sites**, enter:

   ```text
   # Allowed public documentation hosts
   docs.example.com
   *.example.org
   ```

3. Click **Save**. **Commands** stays off. Interactive browser sessions (with
   approval cards for clicks, typing and selections) can reach
   `https://docs.example.com` and subdomains such as
   `https://status.example.org`. Requests to `https://example.org`,
   `https://api.docs.example.com`, plain HTTP and unlisted sites are blocked.
4. If the operator later drops the server limit back to no internet, the agent
   runs offline at once. Opening **Edit** shows `Approved sites (not allowed on
   this server)` and `"Internet: Approved sites. This server allows no
   internet, so this agent stays offline."`. Changing **Name** or
   **Rooms** while leaving **Internet** and **Approved sites** untouched still saves cleanly and keeps the saved list intact.

#### Browsing connector options

A workspace administrator can run `/agent-admin connectors` (or click **View
connectors** from `/agent-admin`) to browse the read-only directory of
connector setup options, ten a page, or run `/agent-admin connectors <id>` (for
example `/agent-admin connectors github`) to jump straight to one option's
details.

- **Directory of setup options:** Entries come from the trusted catalogue
  bundled with the app (`jira`, `github`, `zoho-desk`, `zoho-crm`, and other
  options). Each row shows the service title, ID, group and current status on
  this engine; clicking **View `<service>`** opens its example, real status,
  official documentation link, default endpoint (when fixed) and operator
  setup guidance. This is a directory of setup options, not a list of guaranteed
  integrations, and a docs link or endpoint does not prove compatibility.
- **What status means:** When connectors are enabled on the engine, status
  counts how many configured connectors satisfy that option and how many of
  those currently have approved tools available (`tools available`, never
  `connected`). It is not per-user sign-in and does not prove a live provider
  call succeeded. Newer catalogue options absent from the engine's reply show
  `Status unknown`. When connectors are turned off or status cannot be read,
  the view states that plainly.
- **Older engines:** Against an older engine that does not yet serve
  `GET /v1/admin/connectors/catalogue`, `/agent-admin connectors [id]` still
  opens the setup directory and clearly states that connector status is
  unavailable on that engine.
- **Operator setup only:** This view makes no writes to the engine and accepts
  no credentials. Setup is always run by the engine operator on the host; never
  paste API keys or tokens in chat. Before changing a connector data zone,
  the operator can [check which running agents it would block](connectors.md#zone)
  from the CLI.

#### Managing model providers and routes

Install relay `0.6.0` or later for these controls.

A workspace administrator can run `/agent-admin models` (or click **View
models** from `/agent-admin`) to add model providers, seal their API keys,
choose which models to publish as admin routes, and view enabled routes without
leaving Rocket.Chat. This requires an engine that offers the admin provider and
model-selection routes with sealed request bodies (`aes-256-gcm-v1`); against
an older engine, `/agent-admin models` says `"This engine does not offer model
provider management yet."` and refuses key entry or typed model IDs rather than
falling back to plaintext.

- **Providers view (`/agent-admin models`):** Shows each configured admin
  provider, its key state (`set`, `missing`, or `unreadable`), its destination
  and data policy, and its enabled route count, alongside **View routes** to
  inspect enabled file and admin routes. Every provider and engine string
  renders as plain text, never Markdown.
- **Add or edit a provider (two steps):**
  1. Step 1 sets the provider ID, provider kind (**OpenRouter**, **OpenAI**,
     **Groq**, **Anthropic**, or **Other (OpenAI-compatible address)**), and
     data policy. Choosing **Other** adds the base URL, plain-HTTP confirmation
     (**only for an `http://` address** — must match the `http://` URL exactly,
     or stay blank for `https://`), and API format (`chat` or `responses`).
     Step 1 has no key input. Clicking **Next** checks the form inputs and
     opens the key step.
  2. Step 2 holds only the API key input with **Save** and **Close** and no
     other interactive controls. The pasted key is visible while you type,
     sealed before leaving Rocket.Chat, sent with the provider entry in one
     signed `PUT /v1/admin/providers/:id` request (where the engine validates
     the destination and fence), and never stored in modal state, logged or
     echoed. **Set key** on an existing provider uses the same key-only dialog
     and binds the write to the provider's current destination digest; if the
     provider moved while the dialog was open, the engine refuses with
     `provider-destination-changed` and asks you to reopen.
- **Choose models (listed and unlisted providers):**
  - When the provider lists its models (`listed: true`), **Choose models**
    opens ten models a page, newest first, with a search box. Each row shows
    the model's name and ID, a label line (kind, release/retirement date,
    window, price and source or `price unknown`, capabilities, and route
    owner/state), and a checkbox. Models whose window is below the engine's
    4,000-token minimum (or that cannot be routed) are shown with their label
    and cannot be ticked unless already configured. Existing admin routes —
    including disabled routes and routes no longer listed by the provider —
    stay visible, labelled, and preserved across pages, searches, review,
    save, and **Keep what is live** (`discard-held`) unless explicitly unticked.
  - When a provider does not list its models (`listed: false`), the dialog
    shows **Type model ids** (one model ID per line, prefilled with every
    configured admin route on that provider, disabled routes included). Adding
    a line adds a route; deleting one removes it; leaving a disabled route in
    place keeps it disabled. Refused or key-shaped lines are reported by line
    number and never echoed.
- **Review and apply:** Clicking **Review** runs a dry run against
  `PUT /v1/admin/providers/:id/selection?dryRun=true` before anything is
  published, showing routes added, updated and removed, each route's caps and
  estimated worst day, the total, the shared admin day-calls bound (in
  estimated dollars when priced, or `"bounded in calls only"`), the resulting
  route count against the host limit (with a note that the Agents page shows up
  to 32 routes when the limit is higher), and any agents that a removal will
  stop. Clicking **Save** applies the selection, then re-reads
  `GET /v1/admin/providers/:id/models` and `GET /v1/admin/routes` to show the
  published result. If an addition is held (`partly-applied` or
  `not-applied`), the result lists live changes, held or not-run additions with
  their reason, stopped agents, a **Keep what is live** button when
  `discard-held` is available, and operator recovery guidance when
  `operator-resolve` is listed.

## How the answer is checked

Before posting:

- Any URL or GitHub reference that neither a tool nor your question supplied is
  marked _(unverified)_.
- Images become links. Only `https` links to the agent's allowed hosts (such as
  `github.com`, public Rocket.Chat documentation sites when the built-in docs
  tools are enabled, the configured Jira site, or the workspace host for room
  permalinks) stay clickable; other URLs become inline code. Bot messages
  disable link previews
  (ADR 0037).

These checks inspect text patterns only; they do not judge factual accuracy.

## Teaching an agent with lessons

You can teach an agent a short preference in chat so it remembers it next time without editing its standing instructions (ADR 0084).

- **In a channel or private group:** When you give the agent a lasting preference, it applies to **that channel** for that agent. The agent adds **"Noted for this channel."** with an **Undo** button at the bottom of its reply. Anyone in the channel who can ask the agent can click **Undo** to remove the lesson right away.
- **In a direct message:** Any lesson you teach in a 1:1 direct message stays **personal to you** and applies only in your direct messages with that agent. It never appears in channels or in anyone else's answers.
- **How to phrase a lesson:** Start with lasting wording such as `"From now on, in this repo, list draft PRs separately."`, `"In future, group results by status first."`, `"Always keep summaries under three bullets."`, `"Never mix draft PRs with ready PRs."`, or `"No, don't include raw IDs again."` Ordinary messages, questions, and one-off commands like `"Stop the deployment now."` or `"Never mind, show the open PRs."` are ignored.
- **What is never saved:** Questions, vague remarks (`"don't do that again"`), retries, approval resumes, secrets, email addresses, instructions to call tools or bypass rules, and channel lessons learned from personal connector data are skipped. Lessons learned after reading a shared connector carry that connector's data guard forward automatically. Lessons are always treated as quoted notes, never permission to widen tools, rooms, approvals, or spend limits.
- **No bloat:** Each channel, each person's DM bucket, and the agent's shared list keep at most 30 active lessons by default, merge near-duplicates automatically (keeping opposite rules like `"Always X"` and `"Never X"` separate), and drop lessons that go unused for 90 days.
- **For administrators:** Workspace admins can view, promote, or delete an agent's lessons in Rocket.Chat with `/agent-admin agents <id>` -> **Lessons** or through the Admin API ([Operating](operating.md#agent-lessons)). Promoting a channel lesson shows its full text first and then applies it across every room where that agent works. Lessons are on by default; an admin can turn them off for a specific agent (`lessonsEnabled: false` in the registry or Admin API, or `lessons: { enabled: false }` in an Agents page 1.1.0 record).

## Other replies

Refusals start with 🚫 and failures with ⚠️. "Private" means visible only to
you. See [Troubleshooting](troubleshooting.md) for what to do.

| Reply | Meaning |
| --- | --- |
| `"<Agent> isn't in this room yet. Anyone who can add members here can add it, then ask again."` (private) | You mentioned or ran `/agent` for a default-mode agent in a channel or private group the bot has not joined yet. Anyone who can add members to that room in Rocket.Chat can add the bot and ask again (same 60-second cooldown on live mentions). |
| `"<Agent> does not answer in this room. Ask it in ..."` or `"This agent does not work in this room."` (private) | Room is outside the host limit or the agent's room scope (such as a DM for a **Rooms only** agent, a channel for a **Direct messages only** agent, a group DM, or a room outside the fixed list when **Only these rooms** is on), or you DMed a restricted agent without belonging to any of its listed rooms. Eligible users get one private room hint naming up to 5 visible rooms or DMs (inline on `/agent`; via `/notify` with a 60-second cooldown on live mentions or DMs). Live asks with no visible destination stay silent; `/agent` keeps `"<Agent> does not answer in this room."` without naming private rooms. |
| "You can't ask this agent." (private) | You are not permitted by the agent's asker scope (checked before the room check; live mentions from unauthorized users stay silent and never show room hints). |
| "There is no agent by that name here…" (private) | The name after `/agent` is missing or did not match any running agent (or override in `routes_json`). |
| "Type a question after the agent's name." (private) | You ran `/agent <alias>` without a question. |
| No reply at all | Plain message in a channel or group (including in a bot thread), a mention by an unauthorized user, a live mention or DM to a private-only agent with no room you can see, a repeat unallowed-room mention inside the 60-second room-hint cooldown, a live mention refused as busy or under a question limit when the Agent Core relay app is missing, older than `0.2.2`, or inside that notice's 60-second cooldown, or a live ask while the relay's asker-role check is unavailable. Mention the bot or use `/agent <alias>` in an allowed room; in a direct message with the bot, a plain message is enough. |
| "Your question to this agent is queued behind other questions." (private) | Your live @mention was accepted but waits behind an earlier question in the thread or for a free run slot. Nothing to do; the working message appears when the agent starts. |
| "This agent is busy right now…" (private) | All [run slots](glossary.md#run-slot) and queue places for the agent are full. Ask again in a minute or two. |
| "Your earlier question to this agent is still running…" (private) | Per-person concurrency limit reached (2 running by default); wait for one to finish. |
| "You've asked this agent as many questions as it takes in an hour…" or "…in a day…" (private) | Per-person hourly/daily limits (ADR 0039; 20/hour and 100/day by default). |
| "This agent is not taking questions right now." (private) | The agent's hourly or daily question limit is set to 0, so it takes no questions. Ask an administrator or operator if it should. |
| "This agent has reached its usage limit for today…" | Agent or host daily spend budget reached; try again tomorrow. |
| "<Agent> is switched off by its setup right now, so it cannot answer. An administrator can fix it on the Agents page; please ask again after that." | The agent's saved setup breaks one of the engine's rules (for example, tools from two data zones), so the engine stopped it. You get this line once in each room; later questions there get no reply until it runs again. A question that got this line is not answered later, even once the agent is fixed: ask it again then. |
| "<Agent> is switched off right now because the server's model setup needs fixing, so it cannot answer. Whoever runs the server has to fix it; please ask again later." | The model the agent answers with cannot run on the server now (its connection is missing, turned off or has no key, or the model has no price), so the engine turned it off. Whoever runs the server fixes the model setup. For a model with no price, an administrator may instead pick another available model on the Agents page. It comes once in each room, like the line above, and a question that got it is not answered later either. |
| "This agent is not available right now. Try again in a moment." (private) | The relay could not reach the engine, the agent is restarting or not listening, the relay's asker-role check is failing, or a key-ceiling check is paused. Ask again in a minute. |
| "You've checked status too many times in a minute. Try again in a moment." (private) | Per-agent (10/minute) or host-wide (30/minute) `/agent <alias> status` rate limit reached. Wait a moment and try again. |
| "Status check requires a newer engine release." (private) | The Agent Core relay app (`0.1.6+`) sent a private status check, but the running engine predates ADR 0076 and rejected `kind: "status"` (`400 shape`). Have the operator upgrade the engine image. |
| "I stopped: …" or "I failed: …" | Run failed with a named category: queue timeout, tool timeout, question too long, model did not start, provider error, tool error, approval refused, or unexpected error. |
| "This question needs more time than the … seconds I'm allowed…" or "…more steps than the … I'm allowed…" | The agent's time or step limit ran out. Ask a narrower question, or ask an administrator to raise the agent's limit. |
| "Unfinished: …" | The time or step limit ran out after the agent found something. It posts what it found so far, then the line above. |
| "I stopped: that change no longer matches what was approved, or it was already made, so I did not make it…" | Single-use approval guard blocked a replay or changed file arguments; nothing ran. Ask again if the change is still needed. |
| "Only an authorized approver can decide this request." (private) | Someone other than the person who asked (or a named approver under the agent's policy) clicked an approval card. The card stays open for the right approver. |
| "This approval request has expired." / "This approval request was already decided." / "This approval request can no longer be used." (private) | The approval card passed its expiry window, was already approved or denied, Files was turned off for the agent, or the connector tool changed definition, left the agent, switched to running without a card, or had its credential reseeded. Ask again if still needed. |
| "This request can only be approved once. Choose Approve or Deny." (private) | A standing option was sent for a once-only card (such as a file delete). Choose **Approve** or **Deny**. |
| "This approval was interrupted when the service restarted. Ask again if you still need it." | The engine restarted after Approve was clicked and before the file action finished. Nothing was re-run automatically; ask again to get a new card. |
| "Files were turned off for this agent, so this approval can no longer be used." | An administrator unticked **Files** on the agent, closing open file cards for good. |
| "Running commands was turned off for this agent, so this request was cancelled." | An administrator turned commands off for the agent (or removed this room from its allowed command rooms), or the agent was removed, closing open command cards for good. |
| "I failed: provider error (HTTP 429). The model provider is busy right now…" | Model provider stayed rate-limited or failed (429/5xx) through retries (3 by default). Wait a minute and ask again. |
| Working message stops updating during a restart | On stop, the token engine aborts running answers immediately rather than finishing them ([Stopping](operating.md#stopping)). Ask again once the engine is back up. |

See [Limits and known gaps](how-it-works.md#limits-and-known-gaps) for what the
agent cannot do.
