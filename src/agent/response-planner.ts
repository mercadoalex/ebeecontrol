/**
 * Response plan generator for the Ebeecontrol Agent.
 *
 * Generates response plans based on threat classification:
 * - low: no response actions (empty actions array)
 * - medium: deploy at least 2 additional honeytokens in same namespace
 * - high: pod isolation + IP block + deploy at least 2 additional honeytokens
 * - critical: pod isolation + IP block + deploy at least 2 additional honeytokens
 *
 * Validates: Requirements 5.1, 5.2, 5.3
 */

import { ThreatAssessment } from "../types/index";
import { ThreatClassification } from "./threat-classifier";

/**
 * A planned response action to be executed by the agent.
 */
export interface PlannedAction {
  actionType: "pod_isolation" | "ip_block" | "additional_honeytokens";
  target: string;
  priority: number; // lower = higher priority
}

/**
 * A complete response plan generated from a threat assessment.
 */
export interface ResponsePlan {
  assessmentId: string;
  classification: ThreatClassification;
  namespace: string;
  podId: string;
  actions: PlannedAction[];
  /** Actions that the classification calls for but that were deliberately left out, and why. */
  withheld?: { actionType: PlannedAction["actionType"]; reason: string }[];
}

/**
 * Context needed to generate a response plan that isn't in the ThreatAssessment itself.
 */
export interface ResponseContext {
  namespace: string;
  podId: string;
}

/**
 * Generates a response plan based on the given threat assessment.
 *
 * Rules:
 * - low: no response actions (empty actions array)
 * - medium: deploy at least 2 additional honeytokens in same namespace
 * - high: pod isolation + IP block + deploy at least 2 additional honeytokens
 * - critical: pod isolation + IP block + deploy at least 2 additional honeytokens
 *
 * Priority ordering (lower number = higher priority):
 * 1. Pod isolation (most urgent containment)
 * 2. IP block (prevent further access)
 * 3. Additional honeytokens (expand detection surface)
 */
export function generateResponsePlan(
  assessment: ThreatAssessment,
  context?: ResponseContext
): ResponsePlan {
  const { assessmentId, classification } = assessment;
  const namespace = context?.namespace ?? "";
  const podId = context?.podId ?? "";

  let actions = buildActions(classification, namespace, podId);

  // When pod context could not be retrieved, the classification comes from worst-case
  // defaults. That is right for alerting, but it must not cut a pod off from the network:
  // an outage of the context service would otherwise make every event "critical" and
  // isolate whatever triggered it. A person decides instead.
  const withheld: NonNullable<ResponsePlan["withheld"]> = [];
  if (assessment.contextAvailable === false) {
    const disruptive: PlannedAction["actionType"][] = ["pod_isolation", "ip_block"];
    for (const a of actions) {
      if (disruptive.includes(a.actionType)) {
        withheld.push({
          actionType: a.actionType,
          reason: `pod context unavailable${assessment.contextStatus ? ` (${assessment.contextStatus}${assessment.contextSource ? ` from ${assessment.contextSource}` : ""})` : ""}: classification used worst-case defaults`,
        });
      }
    }
    actions = actions.filter((a) => !disruptive.includes(a.actionType));
  }

  return {
    assessmentId,
    classification,
    namespace,
    podId,
    actions,
    ...(withheld.length > 0 ? { withheld } : {}),
  };
}

/**
 * Builds the list of planned actions based on threat classification.
 */
function buildActions(
  classification: ThreatClassification,
  namespace: string,
  podId: string
): PlannedAction[] {
  if (classification === "low") {
    return [];
  }

  const actions: PlannedAction[] = [];

  // For high and critical: include pod isolation and IP block
  if (classification === "high" || classification === "critical") {
    actions.push({
      actionType: "pod_isolation",
      target: podId,
      priority: 1,
    });

    actions.push({
      actionType: "ip_block",
      target: podId,
      priority: 2,
    });
  }

  // For medium, high, and critical: deploy at least 2 additional honeytokens
  actions.push({
    actionType: "additional_honeytokens",
    target: namespace,
    priority: classification === "medium" ? 1 : 3,
  });

  return actions;
}
