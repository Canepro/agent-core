import { expect, it } from "vitest";
import { canonicalEntry, egressPolicy, engineRevision, hostListed, internetRefusal, type PolicyObject, policyCanonical, policyDigest } from "./egress-policy.ts";

// ADR 0081's shared definition. A regression lets a look-alike, internal or IP-shaped name onto a list, a wildcard reach
// its apex or an unchosen suffix, or consent survive a change to what a command can reach. All names are synthetic.

it("keeps one canonical ASCII form of a host and refuses anything that is not a public DNS name", () => {
  const rows: [string, string | undefined][] = [
    ["Bücher.Example.com", "xn--bcher-kva.example.com"],
    ["xn--bcher-kva.example.com", "xn--bcher-kva.example.com"],
    ["DOCS.Example.COM.", "docs.example.com"],
    ["ＥＸＡＭＰＬＥ.com", "example.com"],
    ["*.Example.com", "*.example.com"],
    ["https://example.com", undefined],
    ["example.com/path", undefined],
    ["example.com:443", undefined],
    ["user@example.com", undefined],
    ["93.184.215.14", undefined],
    ["0x7f.1", undefined],
    ["10.0.0.0/8", undefined],
    ["[::1]", undefined],
    ["intranet", undefined],
    ["localhost", undefined],
    ["printer.local", undefined],
    ["metadata.google.internal", undefined],
    ["1.0.0.127.in-addr.arpa", undefined],
    ["router.home.arpa", undefined],
    ["docs.example", undefined],
    ["site.test", undefined],
    ["hidden.onion", undefined],
    ["-bad.example.com", undefined],
    ["a..example.com", undefined],
    ["*.com", undefined],
    ["*.*.example.com", undefined],
    ["docs.*.example.com", undefined],
  ];
  expect(rows.map(([input]) => canonicalEntry(input))).toEqual(rows.map(([, want]) => want));
});

it("matches an exact entry only itself and a wildcard every deeper name but never its apex", () => {
  const list = ["docs.example.com", "*.cdn.example.net"];
  const rows: [string, boolean][] = [
    ["docs.example.com", true], ["api.docs.example.com", false], ["example.com", false],
    ["img.cdn.example.net", true], ["a.b.cdn.example.net", true], ["cdn.example.net", false], ["evilcdn.example.net", false],
  ];
  expect(rows.map(([host]) => hostListed(host, list))).toEqual(rows.map(([, want]) => want));
});

it("refuses internet on a host that offers none, above the ceiling, or a wildcard the operator did not list", () => {
  const listed = (allowList: string[]) => ({ internet: "allow-list" as const, allowList });
  expect(internetRefusal({}, undefined)).toBeUndefined();
  expect(internetRefusal(listed(["docs.example.com"]), { mode: "none" })).toBe("internet-not-available");
  expect(internetRefusal({ internet: "full" }, { mode: "allow-list" })).toBe("internet-above-ceiling");
  expect(internetRefusal(listed(["docs.example.com"]), { mode: "allow-list" })).toBeUndefined();
  expect(internetRefusal(listed([]), { mode: "allow-list" })).toBe("internet-allow-list-empty");
  expect(internetRefusal({ internet: "full", allowList: ["*.example.co.uk"] }, { mode: "full", hosts: [] })).toBeUndefined();
  expect(internetRefusal(listed(["*.example.co.uk"]), { mode: "full" })).toBe("internet-host-outside-ceiling");
  const ceiling = { mode: "allow-list" as const, hosts: ["*.example.com", "api.example.org"] };
  expect(internetRefusal(listed(["*.example.com", "a.example.com", "api.example.org"]), ceiling)).toBeUndefined();
  for (const list of [["*.a.example.com"], ["example.com"], ["other.example.org"]]) expect(internetRefusal(listed(list), ceiling)).toBe("internet-host-outside-ceiling");
});

it("sends nothing at none and gives every change in what a command can reach, send or skip asking for its own digest", () => {
  const revisions = { runnerRevision: "a".repeat(64), engineRevision: engineRevision("full", undefined) };
  const switches = { files: true, commandLine: true };
  const listed = { ...switches, internet: "allow-list" as const, allowList: ["b.example.com", "a.example.com"] };
  expect(egressPolicy({ ...switches, internet: "none", allowList: ["docs.example.com"] }, revisions)).toBeUndefined();
  const base = egressPolicy(listed, revisions)!;
  expect(base.policy).toMatchObject({ mode: "allow-list", hosts: ["a.example.com", "b.example.com"], ports: [443], ...revisions });
  expect(base.policyDigest).toBe(policyDigest(base.policy));
  // Key order, list order and spelled-out defaults change nothing: both sides hash the same canonical JSON.
  const reordered = Object.fromEntries(Object.entries(base.policy).reverse()) as typeof base.policy;
  expect(policyDigest(reordered)).toBe(base.policyDigest);
  expect(egressPolicy({ ...listed, allowList: ["a.example.com", "b.example.com"], networkedCommandFiles: "staged", fullInternetCommandApproval: "once" }, revisions)?.policyDigest).toBe(base.policyDigest);
  const changed = [
    egressPolicy({ ...listed, allowList: ["a.example.com"] }, revisions),
    egressPolicy({ ...listed, internet: "full" }, revisions),
    egressPolicy({ ...listed, networkedCommandFiles: "conversation" }, revisions),
    egressPolicy({ ...listed, fullInternetCommandApproval: "conversation" }, revisions),
    egressPolicy({ ...listed, files: false }, revisions),
    egressPolicy({ ...listed, commandLine: false }, revisions),
    egressPolicy(listed, { ...revisions, runnerRevision: "b".repeat(64) }),
    egressPolicy(listed, { ...revisions, engineRevision: engineRevision("full", ["*.example.com"]) }),
  ].map((one) => one?.policyDigest);
  expect(new Set([base.policyDigest, ...changed]).size).toBe(9);
  // A field nested later is hashed too, not dropped by a top-level key list.
  const nested = (k: number) => policyDigest({ ...base.policy, extra: { k } } as unknown as PolicyObject);
  expect(nested(1)).not.toBe(nested(2));
});

it("accepts only the one canonical shape of a policy, so one policy never carries two digests", () => {
  const policy = egressPolicy({ internet: "allow-list", allowList: ["b.example.com", "a.example.com"], files: false, commandLine: true },
    { runnerRevision: "a".repeat(64), engineRevision: "b".repeat(64) })!.policy;
  expect(policyCanonical(policy)).toBe(true);
  for (const bad of [
    { hosts: ["b.example.com", "a.example.com"] }, { hosts: ["a.example.com", "a.example.com"] }, { hosts: [] },
    { ports: [443, 443] }, { mode: "full" as const },
  ]) expect(policyCanonical({ ...policy, ...bad })).toBe(false);
  expect(policyCanonical({ ...policy, mode: "full", hosts: [] })).toBe(true);
});
