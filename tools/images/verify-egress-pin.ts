// ADR 0081 section 3. Read the pins from the recipe that is about to be built.
// Let gh verify the artifact, source and signer together against one attestation.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const recipe = readFileSync(process.argv[2] ?? "deploy/engine/egress.Dockerfile", "utf8");
const lines = recipe.split(/\r?\n/).map((line) => line.trim());
const refs = lines.filter((line) => !line.startsWith("#") && /smokescreen/i.test(line));
const digest = /^FROM ghcr\.io\/stripe\/smokescreen(?::[\w.-]+)?@(sha256:[0-9a-f]{64}) AS smokescreen$/.exec(refs[0] ?? "")?.[1];
const commit = /^ADD --checksum=sha256:[0-9a-f]{64} https:\/\/raw\.githubusercontent\.com\/stripe\/smokescreen\/([0-9a-f]{40})\/LICENSE\.txt \/usr\/share\/doc\/smokescreen\/LICENSE\.txt$/.exec(refs[2] ?? "")?.[1];
if (!digest || !commit || refs.length !== 3 || refs[1] !== "COPY --from=smokescreen /smokescreen /smokescreen" ||
    lines.some((line) => /^#\s*escape\s*=/i.test(line) || line.endsWith("\\"))) {
  console.error("Unrecognised Smokescreen image, copy or source pin in the egress recipe.");
  process.exit(1);
}

const repo = "stripe/smokescreen";
const verified = spawnSync("gh", [
  "attestation", "verify", "oci://ghcr.io/" + repo + "@" + digest,
  "--repo", repo, "--signer-repo", repo, "--source-digest", commit, "--deny-self-hosted-runners",
], { stdio: "ignore", timeout: 90_000 });
if (verified.status !== 0) {
  const reason = verified.error && "code" in verified.error && verified.error.code === "ETIMEDOUT" ? "timed out" : verified.error ? "could not start gh" : "gh rejected the check";
  console.error("Smokescreen verification " + reason + ". Check gh access and the pinned source commit.");
  process.exit(1);
}
console.log("Verified", repo, digest, commit);
