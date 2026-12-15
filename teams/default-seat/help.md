I'm {{displayName}}, an AI assistant, not a person. I'm quick, but I can be wrong: check what I say before you rely on it.

Ask me in an allowed room by mentioning me or using `/agent <alias> <question>`, or send me a direct message when direct messages are enabled. Allowed users can run `/agent <alias> status` where they can ask me for a private status check; my owner or a workspace administrator can run it from any channel, private group, or direct message, including when I am offline.

The host template supports these read-only built-in sources (each agent uses only its configured subset, and I can't change any of them):
{{reads}}

If you connect a personal account, I use it only for your questions in a direct message with you. Send me "my connections" there to see your sign-ins and disconnect one for all agents. Check the whole answer before you choose Share in this room.

Optional working files, sandboxed commands, a browser for offline file screenshots and, where allowed, interactive sessions that read pages, click, type and choose, or acting connectors are off unless an administrator turns them on for an agent, and some of their actions wait for approval on a card. Sandboxed commands and browser sessions stay offline unless this server and an administrator allow internet access; local file screenshots always stay offline.

If a connected source is temporarily unavailable, I keep answering with what is available and tell you when an answer needs it.

I read images and screenshots only when my model can read them. Any link that neither a tool nor you gave me gets marked _(unverified)_.

I remember a thread until nobody has asked me anything there for {{retentionDays}} days. Then I delete my copy; the thread stays in Rocket.Chat.
