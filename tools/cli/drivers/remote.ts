// The remote target driver (ADR 0079 PR 3): the engine's admin API over HTTP,
// for a deployment the operator cannot exec into, such as a Kubernetes one. It runs
// no shell and execs into no pod; a command reaches the engine only through
// service/admin-client/.
//
// A target names the admin origin (`admin`, HTTPS, or HTTP to loopback for a
// tunnel) and where the bearer comes from (`token-file`: an owner-only file's
// absolute path, or `-` for stdin piped from a secret store). The bearer is
// read once, when a command first needs it, and never from a command line.

import { bearerFromFile, bearerFromStdin } from "../../../service/admin-client/bearer.ts";
import { type AdminClient, adminClient } from "../../../service/admin-client/client.ts";
import type { Driver } from "../catalogue.ts";
import { Problem } from "../output.ts";
import type { Target } from "../targets.ts";

export function driver(target: Target, stdin: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin): Driver {
  const url = target.settings["admin"] ?? "";
  const source = target.settings["token-file"] ?? "";
  let client: Promise<AdminClient> | undefined;
  return {
    name: "remote",
    team: target.team,
    admin() {
      client ??= (source === "-" ? bearerFromStdin(stdin) : Promise.resolve().then(() => bearerFromFile(source))).then((token) => adminClient({ url, token }));
      return client;
    },
    show() {
      return Promise.reject(new Problem("BLOCKED", "Remote targets reach only the engine's admin API, which has no container status"));
    },
  };
}
