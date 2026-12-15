import { boxEnvKeys, conversationLabel, egressEntrypoint, egressLabel, egressOwnerLabel, endsLabel, instanceLabel, sessionOwner } from "./docker-spec.ts";
import { type EgressSettings, notPublicRanges } from "./egress-network.ts";

// The names the Kubernetes runner and the Kubernetes packaging share (ADR 0081 section 11, amendment of 14 December 2026).
// The runner compares live policies with the expected
// objects before it takes a session or an online request.

type Json = Record<string, unknown>;
export interface PodLabel { key: string; value: string }

/** A browser session's Pod. It never carries the box label, so the box deny-all and admission policy do not pick it. */
export const sessionLabel = "agent-core.canepro.github.io/sandbox-session";
/** An egress gate's Pod (and Job). */
export const egressPodLabel = "agent-core.canepro.github.io/sandbox-egress";
/** An online member (a command box or a session Pod): the egress core's random member id, which the per-member policies select. */
export const memberLabel = "agent-core.canepro.github.io/sandbox-member";
/** The gate's proxy port, its byte-count port, and the session relay's port. */
export const gatePort = 3128, gateStatsPort = 3129, sessionPort = 7070;
export const sessionNetworkPolicy = "agent-core-sandbox-session";
export const egressNetworkPolicy = "agent-core-sandbox-egress";
/** Every per-member policy's name starts with this; the member policy admission rule pins the rest. */
export const memberPolicyPrefix = "ac-egress-m-";
/** The three admission rules (ValidatingAdmissionPolicy names) the runner dry-runs; any one missing keeps online off. */
/** The runner's ServiceAccount: each rule below matches the requests this identity makes, whatever labels they carry. */
export const runnerServiceAccount = "agent-core-sandbox-runner";
/** What the probes put on a known-bad object: a label no runner-made Pod may carry, and an image no rule admits. */
export const foreignLabel = "agent-core.canepro.github.io/probe-foreign", foreignImage = `registry.invalid/probe@sha256:${"0".repeat(64)}`;
export const admissionRules = { egressJob: "agent-core-sandbox-egress-job", memberPolicy: "agent-core-sandbox-egress-policy", session: "agent-core-sandbox-session" } as const;
/** The runner Pod's label (SANDBOX_RUNNER_K8S_RUNNER_LABEL): the one source the session and stats ports accept. */
export const runnerLabelDefault = "app.kubernetes.io/name=agent-core-sandbox-runner";
/**
 * What the runner's Role needs in its own namespace beyond ADR 0080's for each feature: session Pods it creates, and
 * the per-member NetworkPolicies it writes, reads back and removes. RBAC adds rules up, so each stands alone.
 */
export const runnerRoleAdditions: Readonly<Record<"browser" | "egress", readonly Json[]>> = {
  browser: [{ apiGroups: [""], resources: ["pods"], verbs: ["create"] }],
  egress: [{ apiGroups: ["networking.k8s.io"], resources: ["networkpolicies"], verbs: ["create", "get"] }],
};
/** Where the runner's own NetworkPolicy must let it reach for each feature: session relays, and the gates' byte counts. */
export const runnerReach: Readonly<Record<"browser" | "egress", Json>> = {
  browser: { to: [{ podSelector: { matchLabels: { [sessionLabel]: "true" } } }], ports: [{ protocol: "TCP", port: sessionPort }] },
  egress: { to: [{ podSelector: { matchLabels: { [egressPodLabel]: "true" } } }], ports: [{ protocol: "TCP", port: gateStatsPort }] },
};

const policy = (name: string, spec: Json, meta: Json = {}): Json => ({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name, ...meta }, spec });
const tcp = (port: number) => ({ protocol: "TCP", port });
const from = (label: PodLabel) => [{ podSelector: { matchLabels: { [label.key]: label.value } } }];

/** Session Pods: in only from the runner on the session port, nothing out. */
export function sessionPolicy(runner: PodLabel): Json {
  return policy(sessionNetworkPolicy, { podSelector: { matchLabels: { [sessionLabel]: "true" } }, policyTypes: ["Ingress", "Egress"],
    ingress: [{ from: from(runner), ports: [tcp(sessionPort)] }], egress: [] });
}

/**
 * Egress gates: in only from the runner on the stats port (per-member policies add 3128); out on the allowed ports to
 * the public internet minus every non-public range and the operator's deny list (the cluster's pod and service ranges
 * among them), and DNS only to the pinned resolvers. Kubernetes enforces this beneath Smokescreen.
 */
export function egressPolicy(runner: PodLabel, settings: Pick<EgressSettings, "ports" | "resolvers" | "denyCidrs">): Json {
  const except = [...new Set([...notPublicRanges, ...settings.denyCidrs])].sort();
  return policy(egressNetworkPolicy, { podSelector: { matchLabels: { [egressPodLabel]: "true" } }, policyTypes: ["Ingress", "Egress"],
    ingress: [{ from: from(runner), ports: [tcp(gateStatsPort)] }],
    egress: [
      { to: [{ ipBlock: { cidr: "0.0.0.0/0", except } }], ports: settings.ports.map(tcp) },
      { to: settings.resolvers.map((one) => ({ ipBlock: { cidr: `${one.slice(0, -3)}/32` } })), ports: [{ protocol: "UDP", port: 53 }, tcp(53)] },
    ] });
}

/**
 * One online member's two policies: the member may reach its pair's gate on 3128, and that gate accepts 3128 from
 * this member. NetworkPolicy cannot select "same label value as me", so these per-member pairs keep conversations apart.
 */
export function memberPolicies(member: string, pair: string, meta: { labels: Record<string, string>; annotations: Record<string, string> }): [Json, Json] {
  const gate = { podSelector: { matchLabels: { [egressPodLabel]: "true", [egressLabel.pair]: pair } } };
  const self = { [memberLabel]: member };
  return [
    policy(`${memberPolicyPrefix}${member}-out`, { podSelector: { matchLabels: self }, policyTypes: ["Egress"], egress: [{ to: [gate], ports: [tcp(gatePort)] }] }, meta),
    policy(`${memberPolicyPrefix}${member}-in`, { podSelector: gate.podSelector, policyTypes: ["Ingress"], ingress: [{ from: [{ podSelector: { matchLabels: self } }], ports: [tcp(gatePort)] }] }, meta),
  ];
}

const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
  : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).filter(([, one]) => !(Array.isArray(one) && one.length === 0)).sort(([a], [b]) => a.localeCompare(b)).map(([key, one]) => [key, sorted(one)])) : value;
/** Whether a live policy's spec is exactly `expected`'s, ignoring key order and the empty lists the API server drops. */
export const sameSpec = (live: Json | undefined, expected: Json): boolean => live !== undefined && JSON.stringify(sorted(live["spec"] ?? {})) === JSON.stringify(sorted(expected["spec"]));

// The three admission rules (ADR 0081 section 11, amendment of 14 December 2026, as revised after review). Each one
// matches what the runner's own ServiceAccount asks for, not labels the runner chooses, and pins the whole shape, so
// a runner whose code went wrong still cannot open the cluster: every NetworkPolicy it writes is a per-member pair
// (and it can delete nothing else), every Job with the egress label is a closed gate Pod the static egress policy
// selects, and every bare Pod is a closed session Pod the static session policy selects. RBAC cannot say "names with
// this prefix", so the rules carry it. The runner proves each rule by dry run (k8s-egress.ts, k8s-session.ts).
const runnerIs = (serviceAccount: string) => `request.userInfo.username == 'system:serviceaccount:' + request.namespace + ':${serviceAccount}'`;
/** The namespace's admission parameters, the ConfigMap the box rule (ADR 0080) reads too; a binding without it denies. */
export const admissionParams = "agent-core-sandbox-admission";
/**
 * The keys these rules read from it, beside the box rule's `service-account`, `runtime-class` and `engine-label-*`:
 * the browser and egress images by digest and the session wrapper, each as a current and previous value so an upgrade
 * admits both while it rolls, and the gate's pinned resolvers as comma-separated addresses, in order.
 * `onlineAdmissionData` (k8s-pods.ts) writes them from the runner's own settings.
 */
export const onlineParamKeys = ["browser-current", "browser-previous", "session-wrapper-current", "session-wrapper-previous", "egress-current", "egress-previous", "egress-resolvers"] as const;
/** The longest a gate may live (SANDBOX_RUNNER_EGRESS_LEASE_MINUTES at its 1440 ceiling) and a session (3600 s plus its 30 s end grace). */
export const gateDeadlineMax = 1440 * 60, sessionDeadlineMax = 3600 + 31;
/** Labels the Job controller puts on a Job's Pod template. */
const controllerLabels = ["batch.kubernetes.io/controller-uid", "batch.kubernetes.io/job-name", "controller-uid", "job-name"];
/** A gate's labels and an online member's: the egress core's, cut to 40 hex (k8s-egress.ts k8sLabels). */
const egressKeys = [egressOwnerLabel, egressLabel.pair, egressLabel.agent, egressLabel.member, egressLabel.policy, egressLabel.generation];
const gateLabels = [egressPodLabel, ...egressKeys];
const sessionLabels = [sessionLabel, sessionOwner, instanceLabel, conversationLabel, endsLabel];
/**
 * The labels an online member (a session Pod or an online box) may carry beyond its own, and those it must carry: all of
 * the required ones or none of the seven. The box rule (ADR 0080) admits them on a user run by the same lists.
 */
export const memberLabels = [memberLabel, ...egressKeys], memberRequiredLabels = [memberLabel, egressOwnerLabel, egressLabel.pair, egressLabel.generation];
const cel = (values: readonly string[]) => `[${values.map((one) => `'${one}'`).join(", ")}]`;

const pinned = (name: string, operations: string[], group: string, resource: string, conditions: Json[], validations: Json[], variables: Json[] = [], params = false): Json => ({
  apiVersion: "admissionregistration.k8s.io/v1", kind: "ValidatingAdmissionPolicy", metadata: { name },
  spec: { failurePolicy: "Fail", ...(params ? { paramKind: { apiVersion: "v1", kind: "ConfigMap" } } : {}),
    matchConstraints: { resourceRules: [{ apiGroups: [group], apiVersions: ["v1"], operations, resources: [resource] }] },
    matchConditions: conditions, ...(variables.length > 0 ? { variables } : {}), validations },
});
const rule = (message: string, expression: string): Json => ({ message, expression });
const flag = (path: string, field: string) => `(has(${path}.${field}) && ${path}.${field})`;
/**
 * A Pod spec (`v`) that shares nothing with its node, carries no token or service links, runs as `id` under the
 * RuntimeDefault seccomp profile, and runs one closed container with resource limits on size-bounded memory volumes.
 * The same fields the box rule (ADR 0080) pins for a box, so no runner-made Pod is looser than a box.
 */
const closedPod = (v: string, id: number): Json[] => {
  const s = `${v}.securityContext`;
  return [
    rule("shares nothing with its node and picks no node of its own", [
      ...["hostNetwork", "hostPID", "hostIPC", "shareProcessNamespace", "hostUsers"].map((field) => `!${flag(v, field)}`),
      ...["nodeName", "nodeSelector", "hostAliases", "ephemeralContainers", "initContainers", "priorityClassName"].map((field) => `!has(${v}.${field})`),
      // The API server's DefaultTolerationSeconds plugin adds these two to every Pod before validation; no other.
      `(!has(${v}.tolerations) || ${v}.tolerations.all(t, has(t.key) && t.key in ['node.kubernetes.io/not-ready', 'node.kubernetes.io/unreachable'] && has(t.operator) && t.operator == 'Exists' && has(t.effect) && t.effect == 'NoExecute'))`,
      `(!has(${v}.schedulerName) || ${v}.schedulerName == 'default-scheduler')`].join(" && ")),
    rule("carries no token and no service links",
      `has(${v}.automountServiceAccountToken) && ${v}.automountServiceAccountToken == false && has(${v}.enableServiceLinks) && ${v}.enableServiceLinks == false`),
    rule(`runs as user and group ${String(id)}, non-root, under RuntimeDefault seccomp, with no other group, sysctl or label`,
      `has(${s}) && has(${s}.runAsNonRoot) && ${s}.runAsNonRoot == true && has(${s}.runAsUser) && ${s}.runAsUser == ${String(id)} && has(${s}.runAsGroup) && ${s}.runAsGroup == ${String(id)} && has(${s}.seccompProfile) && ${s}.seccompProfile.type == 'RuntimeDefault' && !has(${s}.sysctls) && !has(${s}.supplementalGroups) && !has(${s}.fsGroup) && !has(${s}.seLinuxOptions)`),
    rule("mounts only size-bounded memory volumes",
      `has(${v}.volumes) && ${v}.volumes.all(x, has(x.emptyDir) && has(x.emptyDir.medium) && x.emptyDir.medium == 'Memory' && has(x.emptyDir.sizeLimit) && size(x) == 2)`),
    rule("runs one closed container with resource limits", `size(${v}.containers) == 1 && ${v}.containers.all(c, has(c.securityContext) && !${flag("c.securityContext", "privileged")} && has(c.securityContext.allowPrivilegeEscalation) && c.securityContext.allowPrivilegeEscalation == false && has(c.securityContext.readOnlyRootFilesystem) && c.securityContext.readOnlyRootFilesystem == true && has(c.securityContext.capabilities) && has(c.securityContext.capabilities.drop) && c.securityContext.capabilities.drop == ['ALL'] && !has(c.securityContext.capabilities.add) && (!has(c.securityContext.procMount) || c.securityContext.procMount == 'Default') && !has(c.securityContext.seLinuxOptions) && (!has(c.securityContext.runAsUser) || c.securityContext.runAsUser == ${String(id)}) && (!has(c.securityContext.runAsGroup) || c.securityContext.runAsGroup == ${String(id)}) && (!has(c.securityContext.runAsNonRoot) || c.securityContext.runAsNonRoot == true) && (!has(c.securityContext.seccompProfile) || c.securityContext.seccompProfile.type == 'RuntimeDefault') && has(c.resources) && has(c.resources.limits) && ['cpu', 'memory', 'ephemeral-storage'].all(r, r in c.resources.limits) && !has(c.volumeDevices) && !has(c.envFrom) && !has(c.args) && !has(c.workingDir) && !has(c.lifecycle) && !has(c.livenessProbe) && !has(c.readinessProbe) && !has(c.startupProbe) && !${flag("c", "stdin")} && !${flag("c", "tty")} && (!has(c.ports) || c.ports.all(q, !has(q.hostPort) && !has(q.hostIP))) && has(c.volumeMounts) && c.volumeMounts.all(m, !has(m.subPath) && !has(m.subPathExpr) && !has(m.mountPropagation)))`),
  ];
};
const hasLabel = (path: string, key: string) => `has(${path}.labels) && '${key}' in ${path}.labels && ${path}.labels['${key}'] == 'true'`;
/** Labels closed to `allowed`, so a runner-made Pod never wears another workload's label and falls under its policy or Service. */
const closedLabels = (path: string, allowed: readonly string[]) => `has(${path}.labels) && ${path}.labels.all(k, k in ${cel(allowed)})`;
const peers = (field: string, inner: string, key: string) =>
  `!has(object.spec.${field}) || (size(object.spec.${field}) == 1 && object.spec.${field}.all(r, has(r.${inner}) && size(r.${inner}) == 1 && r.${inner}.all(p, has(p.podSelector) && !has(p.ipBlock) && !has(p.namespaceSelector) && has(p.podSelector.matchLabels) && '${key}' in p.podSelector.matchLabels) && has(r.ports) && size(r.ports) == 1 && r.ports.all(q, q.port == ${String(gatePort)} && (!has(q.protocol) || q.protocol == 'TCP') && !has(q.endPort))))`;
/** The egress label on a Job's own labels or its Pod template's: either one puts the Job under the egress Job rule. */
export const gateJobCondition = `(has(object.metadata.labels) && '${egressPodLabel}' in object.metadata.labels) || (has(object.spec.template.metadata.labels) && '${egressPodLabel}' in object.spec.template.metadata.labels)`;
/**
 * The box rule's (ADR 0080) matchCondition that leaves gate Jobs to the egress Job rule: one the runner creates, and any
 * update of one, since the garbage collector updates a gate Job to drop its foreground-deletion finalizer and a box rule
 * that judged that update would keep the Job forever. Anyone else's gate-labelled create still meets the box rule.
 */
export const boxRuleSkipsGate = `!((${gateJobCondition}) && (${runnerIs(runnerServiceAccount)} || request.operation == 'UPDATE'))`;
/** An IPv4 address in dotted-quad form, as a CEL regex: the gate address a session or an online box takes. */
export const ipv4Pattern = "^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])([.](25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$";

/**
 * The three rules and their bindings for one namespace. The box rule (ADR 0080) must leave the Jobs `gateJobCondition`
 * picks to the egress Job rule, so each Job the runner makes is judged by exactly one of the two. The gate and session
 * rules read the namespace's `admissionParams` ConfigMap; their bindings deny when it is missing.
 */
export function admissionObjects(namespace: string, serviceAccount = runnerServiceAccount): Json[] {
  const runner = { name: "runner", expression: runnerIs(serviceAccount) };
  const writes = "request.operation != 'DELETE'";
  const gatePod = "object.spec.template.spec";
  const gate = [
    rule("a gate Job is named egress-<generation>, runs one Pod once, never retried, within the longest lease",
      `object.metadata.name.matches('^egress-[0-9a-f]{16}$') && object.spec.backoffLimit == 0 && object.spec.parallelism == 1 && object.spec.completions == 1 && has(object.spec.activeDeadlineSeconds) && object.spec.activeDeadlineSeconds <= ${String(gateDeadlineMax)} && !has(object.spec.podFailurePolicy) && !${flag("object.spec", "manualSelector")}`),
    rule("a gate Job and its Pod carry the egress label, the gate's owner, and only the egress core's labels",
      `${hasLabel("object.metadata", egressPodLabel)} && ${hasLabel("object.spec.template.metadata", egressPodLabel)} && '${egressOwnerLabel}' in object.metadata.labels && ${closedLabels("object.metadata", gateLabels)} && ${closedLabels("object.spec.template.metadata", [...gateLabels, ...controllerLabels])}`),
    rule("a gate Pod never restarts, runs as the box ServiceAccount, and resolves only through the pinned resolvers",
      `${gatePod}.restartPolicy == 'Never' && has(${gatePod}.serviceAccountName) && ${gatePod}.serviceAccountName == params.data['service-account'] && ${gatePod}.dnsPolicy == 'None' && has(${gatePod}.dnsConfig) && has(${gatePod}.dnsConfig.nameservers) && ${gatePod}.dnsConfig.nameservers == params.data['egress-resolvers'].split(',') && !has(${gatePod}.dnsConfig.searches) && !has(${gatePod}.dnsConfig.options)`),
    rule("a gate Pod runs our own gate, so it takes no box runtime class and no node affinity", `!has(${gatePod}.runtimeClassName) && !has(${gatePod}.affinity)`),
    ...closedPod(gatePod, 65532),
    rule("a gate Pod runs the admitted egress image's own entrypoint with one policy argument, and mounts only /tmp",
      `${gatePod}.containers[0].name == 'gate' && ${gatePod}.containers[0].image in [params.data['egress-current'], params.data['egress-previous']] && !has(${gatePod}.containers[0].env) && !has(${gatePod}.containers[0].ports) && has(${gatePod}.containers[0].command) && size(${gatePod}.containers[0].command) == ${String(egressEntrypoint.length + 1)} && ${egressEntrypoint.map((part, index) => `${gatePod}.containers[0].command[${String(index)}] == '${part}'`).join(" && ")} && size(${gatePod}.containers[0].command[${String(egressEntrypoint.length)}]) <= 8192 && ${gatePod}.volumes.all(x, x.name == 'tmp') && ${gatePod}.containers[0].volumeMounts.all(m, m.name == 'tmp' && m.mountPath == '/tmp')`),
  ];
  const sp = "object.spec";
  const browser = `${sp}.containers[0]`;
  const online = `'${memberLabel}' in object.metadata.labels`;
  const session = [
    rule("every Pod the runner makes is a session Pod named session-<id>, with only a session's labels and, online, all of a member's",
      `object.metadata.name.matches('^session-[0-9a-f]{32}$') && ${hasLabel("object.metadata", sessionLabel)} && ${closedLabels("object.metadata", [...sessionLabels, ...memberLabels])} && ${cel(sessionLabels.slice(1))}.all(k, k in object.metadata.labels) && (${online} ? ${cel(memberRequiredLabels)}.all(k, k in object.metadata.labels) : !object.metadata.labels.exists(k, k in ${cel(memberLabels)}))`),
    rule("a session Pod never restarts, has the hostname box and a one-second grace, resolves nothing, and ends by the longest session",
      `${sp}.restartPolicy == 'Never' && has(${sp}.hostname) && ${sp}.hostname == 'box' && ${sp}.terminationGracePeriodSeconds == 1 && ${sp}.dnsPolicy == 'None' && has(${sp}.dnsConfig) && has(${sp}.dnsConfig.nameservers) && ${sp}.dnsConfig.nameservers == ['127.0.0.1'] && !has(${sp}.dnsConfig.searches) && !has(${sp}.dnsConfig.options) && has(${sp}.activeDeadlineSeconds) && ${sp}.activeDeadlineSeconds <= ${String(sessionDeadlineMax)}`),
    rule("a session Pod runs as the box ServiceAccount", `has(${sp}.serviceAccountName) && ${sp}.serviceAccountName == params.data['service-account']`),
    rule("a session Pod names the RuntimeClass of its isolation level, and only that one",
      `params.data['runtime-class'] == '' ? !has(${sp}.runtimeClassName) : (has(${sp}.runtimeClassName) && ${sp}.runtimeClassName == params.data['runtime-class'])`),
    rule("a session Pod is scheduled onto the engine Pod's node by one required rule on the engine's label",
      `has(${sp}.affinity) && has(${sp}.affinity.podAffinity) && !has(${sp}.affinity.nodeAffinity) && !has(${sp}.affinity.podAntiAffinity) && !has(${sp}.affinity.podAffinity.preferredDuringSchedulingIgnoredDuringExecution) && has(${sp}.affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution) && size(${sp}.affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution) == 1 && ${sp}.affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution.all(t, t.topologyKey == 'kubernetes.io/hostname' && has(t.labelSelector) && has(t.labelSelector.matchLabels) && !has(t.labelSelector.matchExpressions) && t.labelSelector.matchLabels == {params.data['engine-label-key']: params.data['engine-label-value']} && !has(t.namespaces) && !has(t.namespaceSelector) && !has(t.matchLabelKeys) && !has(t.mismatchLabelKeys))`),
    ...closedPod(sp, 1000),
    rule("a session Pod runs the pinned session wrapper on the admitted browser image: port, secret, idle, end and, online only, the gate's address",
      `${browser}.name == 'browser' && ${browser}.image in [params.data['browser-current'], params.data['browser-previous']] && has(${browser}.command) && size(${browser}.command) == (${online} ? 9 : 8) && ${browser}.command[0] == '/bin/sh' && ${browser}.command[1] == '-c' && ${browser}.command[2] in [params.data['session-wrapper-current'], params.data['session-wrapper-previous']] && ${browser}.command[3] == '--' && ${browser}.command[4] == '${String(sessionPort)}' && ${browser}.command[5].matches('^[0-9a-f]{64}$') && ${browser}.command[6].matches('^[0-9]{1,6}$') && ${browser}.command[7].matches('^[0-9]{1,12}$') && (!(${online}) || ${browser}.command[8].matches('${ipv4Pattern}'))`),
    rule("a session container listens on the session port only, takes only the box's environment, and mounts /tmp and /stage",
      `has(${browser}.ports) && size(${browser}.ports) == 1 && ${browser}.ports[0].containerPort == ${String(sessionPort)} && (!has(${browser}.ports[0].protocol) || ${browser}.ports[0].protocol == 'TCP') && (!has(${browser}.env) || ${browser}.env.all(e, e.name in ${cel([...boxEnvKeys])} && !has(e.valueFrom))) && ${sp}.volumes.all(x, x.name in ['tmp', 'stage']) && ${browser}.volumeMounts.all(m, (m.name == 'tmp' && m.mountPath == '/tmp') || (m.name == 'stage' && m.mountPath == '/stage'))`),
  ];
  const policies = [
    pinned(admissionRules.egressJob, ["CREATE", "UPDATE"], "batch", "jobs", [runner, { name: "gate", expression: gateJobCondition }], gate, [], true),
    pinned(admissionRules.memberPolicy, ["CREATE", "UPDATE", "DELETE"], "networking.k8s.io", "networkpolicies", [runner], [
      rule("the runner removes only per-member policies", `request.operation != 'DELETE' || oldObject.metadata.name.startsWith('${memberPolicyPrefix}')`),
      rule("the runner writes only per-member policies", `${writes} ? object.metadata.name.startsWith('${memberPolicyPrefix}') : true`),
      rule("a per-member policy selects a member or a gate by labels only",
        `${writes} ? (has(object.spec.podSelector.matchLabels) && size(object.spec.podSelector.matchLabels) > 0 && !has(object.spec.podSelector.matchExpressions) && ('${memberLabel}' in object.spec.podSelector.matchLabels || '${egressPodLabel}' in object.spec.podSelector.matchLabels)) : true`),
      rule("a member reaches only a gate, on the proxy port", `${writes} ? (${peers("egress", "to", egressPodLabel)}) : true`),
      rule("a gate accepts only a member, on the proxy port", `${writes} ? (${peers("ingress", "from", memberLabel)}) : true`),
    ]),
    pinned(admissionRules.session, ["CREATE", "UPDATE"], "", "pods", [runner], session, [], true),
  ];
  const paramRef = { name: admissionParams, namespace, parameterNotFoundAction: "Deny" };
  const bindings = Object.values(admissionRules).map((name) => ({
    apiVersion: "admissionregistration.k8s.io/v1", kind: "ValidatingAdmissionPolicyBinding", metadata: { name: `${name}-${namespace}` },
    spec: { policyName: name, validationActions: ["Deny"], ...(name === admissionRules.memberPolicy ? {} : { paramRef }),
      matchResources: { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } } } },
  }));
  return [...policies, ...bindings];
}
