/**
 * Public dependency health status from explicit operator-verified signals.
 * Never assume an unprobed upstream is healthy. Diagnostics, URLs and tokens
 * are not part of the public result.
 */
import type { ComponentStatus, TrustedStatusState } from "@/core/status/types";
import { buildStatusResponse, type ServiceEnv } from "@/core/status/service-config";

export const PUBLIC_DEPENDENCIES = ["horizon", "soroban_rpc"] as const;
export type PublicDependency = (typeof PUBLIC_DEPENDENCIES)[number];
export type DependencySignal = "healthy" | "degraded" | "down";
export type DependencyHealthInput = Partial<Record<PublicDependency, DependencySignal>>;

export interface PublicDependencyDetail {
  readonly id: PublicDependency;
  readonly name: string;
  readonly status: ComponentStatus;
}

export interface PublicCapabilityDetail {
  readonly id: string;
  readonly name: string;
  readonly status: ComponentStatus;
  readonly requires: readonly PublicDependency[];
  readonly optional: readonly PublicDependency[];
}

export interface PublicDependencyHealthDetails {
  readonly dependencies: readonly PublicDependencyDetail[];
  readonly capabilities: readonly PublicCapabilityDetail[];
}

export interface DependencyPublicResponse {
  readonly status: 200 | 503;
  readonly headers: Readonly<Record<string, string>>;
  readonly body:
    | (ReturnType<typeof buildStatusResponse>["body"] & { readonly details?: PublicDependencyHealthDetails })
    | { readonly error: "status_unavailable" };
}

/**
 * A user-facing capability and the upstreams it relies on (#502). A required
 * dependency outage takes the capability down; an optional one only degrades
 * it. Unknown/unprobed dependencies count as degraded, never healthy.
 */
export interface CapabilityDependency {
  readonly id: string;
  readonly name: string;
  readonly requires: readonly PublicDependency[];
  readonly optional?: readonly PublicDependency[];
}

export const DEFAULT_CAPABILITY_GRAPH: readonly CapabilityDependency[] = [
  { id: "account_tools", name: "Account and transaction tools", requires: ["horizon"] },
  { id: "contract_tools", name: "Smart contract tools", requires: ["soroban_rpc"] },
  { id: "fee_insights", name: "Fee insights", requires: ["horizon"], optional: ["soroban_rpc"] }
];

const SEVERITY: Record<DependencySignal, number> = { healthy: 0, degraded: 1, down: 2 };

function signalOf(signals: DependencyHealthInput, id: PublicDependency): DependencySignal {
  const value = Object.hasOwn(signals, id) ? signals[id] : undefined;
  return value === "healthy" || value === "down" ? value : "degraded";
}

/** Rejects cycles-free-but-invalid graphs: unknown deps, duplicate ids, collisions with dependency ids. */
export function validateCapabilityGraph(graph: readonly CapabilityDependency[]): readonly string[] {
  const errors: string[] = [];
  const seen = new Set<string>(PUBLIC_DEPENDENCIES);
  for (const node of graph) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(node.id)) errors.push(`invalid capability id: ${node.id}`);
    if (seen.has(node.id)) errors.push(`duplicate component id: ${node.id}`);
    seen.add(node.id);
    if (node.requires.length === 0 && (node.optional ?? []).length === 0) {
      errors.push(`capability ${node.id} declares no dependencies`);
    }
    for (const dep of [...node.requires, ...(node.optional ?? [])]) {
      if (!(PUBLIC_DEPENDENCIES as readonly string[]).includes(dep)) {
        errors.push(`capability ${node.id} depends on unknown dependency ${dep}`);
      }
    }
  }
  return errors;
}

/** Status of one capability derived from its dependency signals. */
export function deriveCapabilityStatus(
  node: CapabilityDependency,
  signals: DependencyHealthInput
): ComponentStatus {
  let worstRequired = 0;
  for (const dep of node.requires) worstRequired = Math.max(worstRequired, SEVERITY[signalOf(signals, dep)]);
  let worstOptional = 0;
  for (const dep of node.optional ?? []) worstOptional = Math.max(worstOptional, SEVERITY[signalOf(signals, dep)]);
  if (worstRequired === 2) return "major_outage";
  if (worstRequired === 1 || worstOptional > 0) return "degraded";
  return "operational";
}

export interface DependencyStatusOptions {
  /** Capabilities to publish alongside raw dependencies. Omit for the legacy payload. */
  readonly capabilities?: readonly CapabilityDependency[];
}

export function buildDependencyHealthDetails(
  signals: DependencyHealthInput,
  graph: readonly CapabilityDependency[] = DEFAULT_CAPABILITY_GRAPH
): PublicDependencyHealthDetails {
  const dependencies: PublicDependencyDetail[] = PUBLIC_DEPENDENCIES.map((id) => {
    const signal = Object.hasOwn(signals, id) ? signals[id] : undefined;
    const status: ComponentStatus =
      signal === "healthy" ? "operational" :
      signal === "down" ? "major_outage" : "degraded";
    return {
      id,
      name: id === "horizon" ? "Horizon API" : "Soroban RPC",
      status
    };
  });
  const capabilities: PublicCapabilityDetail[] = graph.map((node) => ({
    id: node.id,
    name: node.name,
    status: deriveCapabilityStatus(node, signals),
    requires: node.requires,
    optional: node.optional ?? []
  }));
  return { dependencies, capabilities };
}

export function buildDependencyPublicStatus(
  env: ServiceEnv,
  now: number,
  signals: DependencyHealthInput,
  options: DependencyStatusOptions = {}
): DependencyPublicResponse {
  const graph = options.capabilities ?? [];
  const graphErrors = validateCapabilityGraph(graph);
  if (graphErrors.length > 0) {
    // Misconfiguration is an operator bug; fail closed with only raw deps.
    return buildDependencyPublicStatus(env, now, signals);
  }
  const dependencyComponents = PUBLIC_DEPENDENCIES.map((id) => {
    const signal = Object.hasOwn(signals, id) ? signals[id] : undefined;
    const status: ComponentStatus =
      signal === "healthy" ? "operational" :
      signal === "down" ? "major_outage" : "degraded";
    return {
      id,
      name: id === "horizon" ? "Horizon API" : "Soroban RPC",
      status,
      visibility: "public" as const
    };
  });
  const capabilityComponents = graph.map((node) => ({
    id: node.id,
    name: node.name,
    status: deriveCapabilityStatus(node, signals),
    visibility: "public" as const
  }));
  const components = [...dependencyComponents, ...capabilityComponents];
  const trusted: TrustedStatusState = { components, incidents: [], maintenance: [] };
  const response = buildStatusResponse(env, now, trusted);
  if ("error" in response.body) {
    return { status: response.status, headers: response.headers, body: response.body };
  }
  const details = buildDependencyHealthDetails(signals, graph);
  return {
    status: response.status,
    headers: response.headers,
    body: { ...response.body, details }
  };
}

/**
 * A status provided through a private, already-authenticated monitor can be
 * reported explicitly. Environment configuration alone is NOT a live probe.
 * Missing/invalid signals appear degraded; no URL or error text leaks.
 */
export function parseDependencySignals(
  input: Readonly<Record<string, unknown>>
): DependencyHealthInput {
  const output: DependencyHealthInput = {};
  for (const id of PUBLIC_DEPENDENCIES) {
    const value = input[id];
    if (value === "healthy" || value === "degraded" || value === "down") {
      output[id] = value;
    }
  }
  return output;
}
