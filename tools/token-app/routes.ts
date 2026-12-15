import { readFileSync } from "node:fs";
import { parseRegistry } from "../../service/token-agent/model.ts";
import { relayRoutes, shortcutFlags } from "../../service/token-agent/relay-routes.ts";

// The relay app's optional routes_json overrides from the token host's
// registry file and the shortcuts given (service/token-agent/relay-routes.ts),
// to paste into the app's settings. The registry names token files, never
// their contents; only names and agent ids are printed. A name given twice for
// two agents, another agent's name, or a name the relay refuses, stops with a
// fixed code.
//   node tools/token-app/routes.ts <registry.json> [--shortcut <name>=<agentId> ...]

const [file, ...flags] = process.argv.slice(2);
if (file === undefined) throw new Error("usage: node tools/token-app/routes.ts <registry.json> [--shortcut <name>=<agentId> ...]");
const shortcuts = shortcutFlags(flags);
process.stdout.write(`${JSON.stringify(relayRoutes(parseRegistry(JSON.parse(readFileSync(file, "utf8"))).agents, shortcuts), null, 2)}\n`);
