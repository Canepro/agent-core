# Contributing

Use Node.js 22 at the version in [the version file](../.nvmrc) and npm 10.9
or later. Install the locked dependencies with `npm ci --ignore-scripts`.
Keep contributions small and cover changes at the user or operator boundary.

Use **Actions → Verify Agent Core → Run workflow** to run the checks
without publishing anything. The workflow runs only when requested.

For equivalent checks, use an isolated Linux CI environment with ShellCheck,
PostgreSQL client tools and a disposable PostgreSQL database. Set
`AGENT_CORE_TEST_DATABASE_URL` to the test database. Run
`bash tools/gate/run.sh` from the repository root. It checks the dependency
lock, types, lint, tests, shell scripts, secrets and commit messages.
Use conventional commit subjects, such as `fix(relay): handle an empty reply`.

Use scripted models, fake HTTP and synthetic data. Keep credentials, real
conversations, customer files, machine settings and private URLs out of
the repository. Update the user guides for changes people will notice.
Document new dependencies and their licence terms in the pull request.

The engine runs separately from the Rocket.Chat relay. Keep workspace
access, tool approvals, data controls and model redaction in the engine.
Use the [security guide](security.md) when changing those boundaries.
