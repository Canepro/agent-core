# Third-party software

The [MIT licence](LICENSE) covers Agent Core. Dependencies and externally
supplied content keep their own terms. Rocket.Chat is the chat platform
this independent project integrates with.

## Source and packages

The [main lockfile](package-lock.json) and [browser lockfile](deploy/engine/browser-session/package-lock.json)
pin the packages used to build and run the project. Retain each package's
licence and notice files when redistributing it. The MIT terms for
`ssh2`, `cpu-features` and `buildcheck` are in their package archives.

The MCP client includes code from other libraries. Keep the
[bundled notices](service/connections/THIRD-PARTY-NOTICES.txt) with the
client's own licence, which includes both Apache 2.0 and MIT terms.
Keep the weather attribution supplied by the service when displaying
data from the Norwegian Meteorological Institute.

## Before distributing builds

Review the actual bundle and its dependency licences for each platform.
Include required copyright notices and licence texts alongside the CLI
and relay. Preserve licences for the container base, Node.js, browsers,
fonts and the Smokescreen proxy when shipping images. Builds with Sharp
can include LGPL-licensed libvips binaries. Check source availability,
replacement and notice requirements for the binaries you ship.
The repository contains no published release binaries or container images.
