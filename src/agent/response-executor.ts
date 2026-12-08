/**
 * Response Executor for the Ebeecontrol Agent.
 *
 * Executes response plans based on threat classification:
 * - Pod isolation via Kubernetes API (10s timeout, 3 retries, 5s interval)
 * - IP blocking via network policy (10s timeout, 3 retries, 5s interval)
 * - Additional honeytoken deployment for medium+ threats
 *
 * Logs all actions with type, target, timestamp, classification, and result.
 * Handles isolation failure: alert + retry; exhaustion: critical alert.
 * Handles IP block failure: alert + retry.
 *
 * Validates: Requirements 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7
 */

import { v4 as uuidv4 } from "uuid";
import { ResponseAction, ThreatAssessment } from "../types/index";
import { retryWithFixedInterval } from "../utils/retry";
import { AuditLog } from "./audit-log";
import { ResponsePlan, PlannedAction } from "./response-planner";
import { ResponseSkippedError } from "../koney/response-guard";

type ActionOutcome = "success" | "failure" | "skipped";

/**
 * Dependencies required by the response executor.
 */
export interface ResponseExecutorDependencies {
  /**
   * Isolate a pod. Resolve only when the pod was actually isolated. Throw
   * ResponseSkippedError to decline (dry-run, protected namespace, pod gone); any other
   * error is a failure and is retried.
   */
  isolatePod: (podId: string, namespace: string) => Promise<void>;
  /** Block ingress to a pod. Same contract as isolatePod. */
  blockIp: (podId: string, namespace: string) => Promise<void>;
  deployHoneytokens: (namespace: string, count: number) => Promise<void>;
  sendAlert: (message: string) => Promise<void>;
  auditLog: AuditLog;
}

/**
 * Result of executing a response plan.
 */
export interface ResponseExecutionResult {
  actions: ResponseAction[];
  allSucceeded: boolean;
  criticalFailures: string[];
}

/**
 * Executes a response plan based on the threat assessment.
 *
 * Actions are executed in priority order (lower priority number = higher priority).
 * Each action is retried with fixed intervals on failure:
 * - pod_isolation: 3 retries, 5s interval; alert on each failure; critical alert on exhaustion
 * - ip_block: 3 retries, 5s interval; alert on each failure
 * - additional_honeytokens: deploy 2+ honeytokens in the namespace
 *
 * All actions are logged to the audit log with type, target, timestamp, classification, and result.
 */
export async function executeResponse(
  plan: ResponsePlan,
  assessment: ThreatAssessment,
  deps: ResponseExecutorDependencies
): Promise<ResponseExecutionResult> {
  const actions: ResponseAction[] = [];
  const criticalFailures: string[] = [];

  // Sort actions by priority (lower number = higher priority)
  const sortedActions = [...plan.actions].sort(
    (a, b) => a.priority - b.priority
  );

  for (const plannedAction of sortedActions) {
    const result = await executeSingleAction(
      plannedAction,
      plan,
      assessment,
      deps,
      criticalFailures
    );
    actions.push(result);
  }

  // Withheld actions (not planned because the situation was uncertain) are recorded and
  // raised to a person; they are not silently dropped.
  for (const withheld of plan.withheld ?? []) {
    deps.auditLog.log({
      decisionType: "response",
      decisionRationale: `Withheld ${withheld.actionType}: ${withheld.reason}`,
      inputDataSummary: `target=${plan.podId}, namespace=${plan.namespace}, classification=${assessment.classification}, assessmentId=${assessment.assessmentId}`,
      outcome: "skipped (needs a person to decide)",
    });
    await deps.sendAlert(
      `${withheld.actionType} was NOT performed for ${plan.namespace}/${plan.podId} (${assessment.classification}): ${withheld.reason}. Review manually.`
    );
  }

  // A skipped or failed action means the threat was not contained.
  const allSucceeded = actions.every((a) => a.result === "success");

  return {
    actions,
    allSucceeded,
    criticalFailures,
  };
}

/**
 * Executes a single planned action with appropriate retry logic.
 */
async function executeSingleAction(
  plannedAction: PlannedAction,
  plan: ResponsePlan,
  assessment: ThreatAssessment,
  deps: ResponseExecutorDependencies,
  criticalFailures: string[]
): Promise<ResponseAction> {
  const actionId = uuidv4();
  const timestamp = new Date().toISOString();

  let result: ActionOutcome = "failure";
  let retryCount = 0;
  let detail = "";

  switch (plannedAction.actionType) {
    case "pod_isolation":
      ({ result, retryCount, detail } = await executePodIsolation(
        plan.podId,
        plan.namespace,
        deps,
        criticalFailures
      ));
      break;

    case "ip_block":
      ({ result, retryCount, detail } = await executeIpBlock(plan.podId, plan.namespace, deps));
      break;

    case "additional_honeytokens":
      ({ result, retryCount, detail } = await executeHoneytokenDeployment(
        plan.namespace,
        deps
      ));
      break;
  }

  const responseAction: ResponseAction = {
    actionId,
    actionType: plannedAction.actionType,
    target: plannedAction.target,
    timestamp,
    threatClassification: assessment.classification,
    result,
    retryCount,
  };

  // Log the action to the audit log
  deps.auditLog.log({
    decisionType: "response",
    decisionRationale: `Executed ${plannedAction.actionType} for ${assessment.classification} threat`,
    inputDataSummary: `target=${plannedAction.target}, classification=${assessment.classification}, assessmentId=${assessment.assessmentId}`,
    outcome: `${result} (retries: ${retryCount})${detail ? `: ${detail}` : ""}`,
  });

  return responseAction;
}

/**
 * Executes pod isolation with retry logic.
 * - 3 retries, 5s interval
 * - Alert on each failure
 * - Critical alert on exhaustion
 */
async function executePodIsolation(
  podId: string,
  namespace: string,
  deps: ResponseExecutorDependencies,
  criticalFailures: string[]
): Promise<{ result: ActionOutcome; retryCount: number; detail: string }> {
  let retryCount = 0;

  try {
    await retryWithFixedInterval({
      operation: () => deps.isolatePod(podId, namespace),
      // A deliberate refusal is not an error to retry.
      shouldRetry: (error: Error) => !(error instanceof ResponseSkippedError),
      maxRetries: 3,
      intervalSeconds: 5,
      onRetry: async (attempt, error) => {
        retryCount = attempt + 1;
        await deps.sendAlert(
          `Pod isolation failed for ${podId} (attempt ${attempt + 1}): ${error.message}. Retrying...`
        );
      },
    });
    return { result: "success", retryCount, detail: "" };
  } catch (error) {
    if (error instanceof ResponseSkippedError) {
      await deps.sendAlert(`Pod isolation skipped for ${namespace}/${podId}: ${error.reason}`);
      return { result: "skipped", retryCount, detail: error.reason };
    }
    retryCount = 3;
    const errorMessage =
      error instanceof Error ? error.message : String(error);

    // Critical alert on exhaustion
    await deps.sendAlert(
      `CRITICAL: Pod isolation failed for ${podId} after all retries exhausted. Manual intervention required. Last error: ${errorMessage}`
    );
    criticalFailures.push(
      `Pod isolation failed for ${podId}: ${errorMessage}`
    );

    return { result: "failure", retryCount, detail: errorMessage };
  }
}

/**
 * Executes IP blocking with retry logic.
 * - 3 retries, 5s interval
 * - Alert on each failure
 */
async function executeIpBlock(
  podId: string,
  namespace: string,
  deps: ResponseExecutorDependencies
): Promise<{ result: ActionOutcome; retryCount: number; detail: string }> {
  let retryCount = 0;

  try {
    await retryWithFixedInterval({
      operation: () => deps.blockIp(podId, namespace),
      shouldRetry: (error: Error) => !(error instanceof ResponseSkippedError),
      maxRetries: 3,
      intervalSeconds: 5,
      onRetry: async (attempt, error) => {
        retryCount = attempt + 1;
        await deps.sendAlert(
          `IP block failed for ${podId} (attempt ${attempt + 1}): ${error.message}. Retrying...`
        );
      },
    });
    return { result: "success", retryCount, detail: "" };
  } catch (error) {
    if (error instanceof ResponseSkippedError) {
      return { result: "skipped", retryCount, detail: error.reason };
    }
    retryCount = 3;
    const errorMessage =
      error instanceof Error ? error.message : String(error);

    await deps.sendAlert(
      `IP block failed for ${podId} after all retries exhausted. Last error: ${errorMessage}`
    );

    return { result: "failure", retryCount, detail: errorMessage };
  }
}

/**
 * Executes honeytoken deployment (2+ honeytokens in the namespace).
 */
async function executeHoneytokenDeployment(
  namespace: string,
  deps: ResponseExecutorDependencies
): Promise<{ result: ActionOutcome; retryCount: number; detail: string }> {
  try {
    await deps.deployHoneytokens(namespace, 2);
    return { result: "success", retryCount: 0, detail: "" };
  } catch (error) {
    return { result: "failure", retryCount: 0, detail: error instanceof Error ? error.message : String(error) };
  }
}
