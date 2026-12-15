import { isDeepStrictEqual as same } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type AdminClient, AdminError } from "../../../service/admin-client/client.ts";
import { readSkills } from "../../../service/admin-client/skills.ts";
import { routeConsole } from "../../../service/console.ts";
import { loadSkills } from "../../../service/skills.ts";
import { checkParent, compose, composeSetup, preserveAccess, restart } from "../skills-compose.ts";
import { readSourceJson } from "../../../service/skill-state.ts";
import { checkedPin, skillUnion } from "../../../service/team.ts";
import type { Context } from "../catalogue.ts";
import { type Answer, type Planned, Problem, unexpected } from "../output.ts";
import { fetchSkills } from "./skills-fetch.ts";
import { skillsClient } from "./skills-list.ts";

const next = "agent-core skills list";
const blocked = (reason: string) => new Problem("BLOCKED", reason, next);
const pinAt = (path: string) => checkedPin(readSourceJson(path, basename(path)));
export async function plan(context: Context): Promise<Planned | Answer> {
  const [version = "", source] = context.args;
  if (!/^[0-9a-f]{40}$/.test(version)) throw blocked("Use a full 40-character Git commit for the skills version");
  const file = context.flags["pin"], onCompose = context.flags["compose"] === true || file === undefined;
  let client: AdminClient, live: Awaited<ReturnType<typeof readSkills>>;
  try { client = await skillsClient(context); live = await readSkills(client); } catch (error) {
    const missing = error instanceof AdminError && (error.status === 404 || ["unreachable", "timeout"].includes(error.code));
    if (!onCompose || !(missing || error instanceof Problem)) throw error;
    return { ...unexpected(error), next: composeSetup };
  }
  if (live.teamPinned) throw blocked("This image pins its own skills. Use a team that loads the deployment's source");
  if (live.commit === version && !live.healthy) throw blocked("The engine is unhealthy at this version");
  if (live.commit === version) return { state: "OK", answer: "The engine already uses this skills version" };
  try {
    const local = onCompose ? compose(client) : undefined;
    const lock = local ? join(dirname(local.dir), ".skills-update") : undefined;
    const interrupted = () => new Problem("BLOCKED", `Check the update lock at ${lock ?? ""}`, "Check no update is running, inspect previous for recovery, then move the stale lock aside");
    if (lock && existsSync(lock)) throw interrupted();
    const path = typeof file === "string" ? resolve(file) : join(local?.dir ?? "", "pin.json");
    const pin = pinAt(path);
    const mounted = local && pinAt(join(local.dir, "pin.json"));
    if (mounted && (mounted.commit !== live.commit || !live.healthy || mounted.repository !== pin.repository)) throw blocked("Check the engine's health and mounted pin before updating");
    const dedicated = (dir: string) => readdirSync(dir).every((name) => ["pin.json", "skills", "skills-needs.json"].includes(name));
    if (local && !dedicated(local.dir))
      throw blocked("The mount holds files outside the fetched source. Use a dedicated skills folder");
    const stage = async (out: string) => {
      fetchSkills({ ...pin, commit: version }, out, source, process.env, join(dirname(path), "skills-needs.json"), true);
      const target = pinAt(join(out, "pin.json")), names = skillUnion(target), sidecar = join(out, "skills-needs.json");
      routeConsole(() => undefined, names);
      try { await loadSkills(out, names); } catch { throw blocked("The engine cannot load this version. Check the skills' SKILL.md files"); }
      return { target, needs: existsSync(sidecar) ? readSourceJson(sidecar, "skills-needs.json") : undefined };
    };
    const scratch = mkdtempSync(join(tmpdir(), "skills-plan-"));
    const candidate = await stage(join(scratch, "source")).finally(() => { rmSync(scratch, { recursive: true, force: true }); });
    const { target } = candidate, names = skillUnion(target);
    const lines = live.agents.flatMap(({ id, selected }) => {
      const was = (selected ?? live.defaults).filter((name) => live.names.includes(name));
      const kept = (selected ?? target.skills).filter((name) => names.includes(name));
      const lost = was.filter((name) => !kept.includes(name));
      return kept.length + lost.length === 0 ? [] : [`${id} · selected: ${kept.join(", ") || "none"} · loses: ${lost.join(", ") || "none"}`];
    });
    if (lines.length === 0) lines.push("No agent selects a skill in either version");
    if (candidate.needs !== undefined) lines.push(typeof file === "string" ? "Uses skills-needs.json beside the supplied pin" :
      `Keeps skills-needs.json from ${live.commit}. If needs changed, use --compose --pin <file> with an updated sidecar beside it`);
    const summary = `move skills from ${live.commit || "none"} to ${version}`;
    if (!local || lock === undefined) return { state: context.flags["apply"] ? "BLOCKED" : "OK", answer: `Image deployment plan only: ${summary}`, plan: lines, next: "Release the new skills content image through your image deployment pipeline" };
    lines.push("Apply restarts the Compose engine. Answers in flight are cut off.");
    return { summary, lines, async apply() {
      checkParent(local.dir);
      try { mkdirSync(lock, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw interrupted();
        throw new Problem("BLOCKED", "Cannot write beside the mounted skills folder", "Run as the operator with write access to the parent folder");
      }
      const staged = join(lock, "source"), old = join(lock, "previous");
      let verified = false;
      try {
        if (!same(await stage(staged), candidate) || !same(await readSkills(client), live) || !same(compose(client), local)
          || !dedicated(local.dir) || !same(pinAt(join(local.dir, "pin.json")), mounted))
          throw blocked("The engine or source changed. Review a fresh plan");
        preserveAccess(local.dir, staged);
        let swapped = false;
        renameSync(local.dir, old);
        try {
          renameSync(staged, local.dir);
          swapped = true;
          await restart(client, local.id, version);
        } catch {
          try {
            if (swapped) renameSync(local.dir, staged);
            renameSync(old, local.dir);
            if (swapped) await restart(client, local.id, live.commit);
          } catch {
            if (existsSync(old)) throw new Problem("ERROR", `Previous skills remain at ${old}`, `Restore it to ${local.dir}, then docker restart ${local.id}`);
            throw new Problem("ERROR", `Previous skills are back at ${local.dir} but engine health is unconfirmed`, "docker compose logs engine");
          }
          throw blocked(swapped ? "Update failed. The previous skills were restored and verified" : "Swap failed. The previous skills are in place and the engine was not restarted");
        }
        const answer = `Engine healthy with skills ${version}`;
        verified = true;
        try { rmSync(old, { recursive: true }); rmdirSync(lock); }
        catch { return { state: "OK", answer, next: `Check no update is running, then move the leftover lock at ${lock} aside` }; }
        return { state: "OK", answer, next };
      } catch (error) {
        if (error instanceof Problem) throw new Problem(error.state, error.message, error.next ?? next);
        throw new Problem("ERROR", "Check the mounted source and engine status before retrying", next);
      } finally {
        if (!verified) {
          try {
            rmSync(staged, { recursive: true, force: true });
            if (!existsSync(old)) rmdirSync(lock);
          } catch { /* Keep the original recovery step. The next plan identifies the stale lock. */ }
        }
      }
    } };
  } catch (error) {
    if (error instanceof Problem) throw new Problem(error.state, error.message, error.next ?? next);
    throw blocked("Check the Compose project or --pin file and Git source");
  }
}
