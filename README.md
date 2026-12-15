# Agent Core

Agent Core runs AI agents in Rocket.Chat. Each agent has its own bot account,
allowed rooms, tools, instructions, model and spending limit. A relay app
handles chat interactions. A separate Node.js service runs the agents with
Mastra and stores state in PostgreSQL.

## Ask an agent

In a room where the bot is available, mention it or use its short name.
For an agent called `help`, try the following command.

```text
/agent help How do I configure allowed rooms?
```

Reply in the thread to follow up. See the [chat guide](docs/using.md)
for direct messages, file handling and approval cards.

## Build from source

Use the Node.js version in [.nvmrc](.nvmrc), npm 10.9 or later and Git.
Run these commands from the project root in an isolated build environment.

```sh
npm ci --ignore-scripts
node tools/release/build.ts .runtime/build/files
cd .runtime/build/files
sha256sum -c SHA256SUMS
```

The build replaces its output directory and writes notes beside it.
It produces the operator CLI and a relay app ZIP. On macOS, use
`shasum -a 256 -c SHA256SUMS` to check the files.

Start with the [installation guide](docs/deploying.md) and
[Docker Compose setup](deploy/engine/README.md). You will need a
Rocket.Chat workspace, PostgreSQL and a configured model provider.
Build your own engine image and supply your own credentials.
The `default-seat` template works without a separate skills repository.

## Guides

| Task | Documentation |
| --- | --- |
| Choose models, tools and limits | [Configuration](docs/configuration.md) and [connectors](docs/connectors.md) |
| Understand approvals and data access | [Security](docs/security.md) and [architecture](docs/how-it-works.md) |
| Operate a deployment | [Operations](docs/operating.md), [troubleshooting](docs/troubleshooting.md) and [glossary](docs/glossary.md) |
| Work on the code | [Contributing](docs/contributing.md), [relay app](tools/token-app/README.md) and [changelog](CHANGELOG.md) |

Agent Core is an independent project. See the [MIT licence](LICENSE)
and [third-party notices](THIRD_PARTY.md).
