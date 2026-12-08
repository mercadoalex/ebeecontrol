/**
 * Threat Assessment Workflow for the Ebeecontrol Agent.
 *
 * Orchestrates the threat assessment process:
 * 1. Receives an access event
 * 2. Asks the configured ContextEnricher for pod context (Dynatrace, or any other source)
 * 3. Classifies threat using context or defaults to high on timeout
 * 4. Returns a ThreatAssessment with UUID, classification, inputs, timestamp, and latency
 *
 * Validates: Requirements 4.1, 4.3, 4.4, 4.5
 */

import { v4 as uuidv4 } from "uuid";
import { AccessEvent, PodContext, ThreatAssessment } from "../types/index";
import { ThreatClassification } from "./threat-classifier";
import { ContextEnricher } from "../context/enricher";
import { anomalyScoreOf, enricherFromPodContextSource, noContextEnricher } from "../context/adapters";

/**
 * Legacy single-method provider (implemented by DynatraceClient). Prefer `contextEnricher`.
 * A provider that returns null is treated as "missing"; anything else is "present".
 */
export interface PodContextProvider {
  getPodContext(podId: string, namespace: string): Promise<PodContext | null>;
}

/**
 * Dependencies injected into the threat assessment workflow.
 * Supply `contextEnricher`. `podContextProvider` is accepted for existing callers and wrapped
 * with validation. With neither, no context is available and disruptive actions are withheld.
 */
export interface ThreatAssessmentDependencies {
  contextEnricher?: ContextEnricher;
  /** @deprecated Use contextEnricher. */
  podContextProvider?: PodContextProvider;
  classifyThreat: (context: PodContext) => ThreatClassification;
  classifyThreatWithDefaults: (context: Partial<Pick<PodContext, "namespaceClassification" | "serviceCriticality" | "anomalyScore" | "davisAnomalyScore">>) => ThreatClassification;
  generateId?: () => string;
  now?: () => Date;
}

/**
 * Default inputs used when pod context is unavailable (timeout or error).
 * These represent the highest-risk defaults per requirement 4.5.
 */
const HIGH_RISK_DEFAULTS = {
  namespaceClassification: "production" as const,
  serviceCriticality: 5,
  anomalyScore: 1.0,
  davisAnomalyScore: 1.0,
};

/**
 * Creates a threat assessment workflow function.
 *
 * The workflow:
 * 1. Records the start time for latency tracking
 * 2. Queries Dynatrace for pod context (3s timeout built into the client)
 * 3. If context is null (timeout/error): classifies using highest-risk defaults
 * 4. If context is present: classifies using the actual context
 * 5. Returns a ThreatAssessment with UUID, classification, inputs, timestamp, and latency
 *
 * Validates: Requirements 4.1, 4.3, 4.4, 4.5
 */
export function createThreatAssessmentWorkflow(
  dependencies: ThreatAssessmentDependencies
) {
  const {
    classifyThreat,
    classifyThreatWithDefaults,
    generateId = uuidv4,
    now = () => new Date(),
  } = dependencies;

  const enricher: ContextEnricher =
    dependencies.contextEnricher ??
    (dependencies.podContextProvider
      ? enricherFromPodContextSource("pod-context-provider", dependencies.podContextProvider, {
          anomalyScore: true,
          serviceCriticality: true,
          namespaceClassification: true,
        })
      : noContextEnricher);

  /**
   * Assesses the threat level of an access event.
   *
   * - Queries Dynatrace for pod context (3s timeout, returns null on timeout)
   * - If context is null: uses classifyThreatWithDefaults({}) which defaults to high
   * - If context is present: uses classifyThreat(context)
   * - Tracks assessment latency (time from event receipt to classification complete)
   * - Must complete within 5 seconds of receiving the event (requirement 4.4)
   */
  async function assessThreat(event: AccessEvent): Promise<ThreatAssessment> {
    const startTime = now();

    // Ask the configured context source. Only "present" context may drive disruptive actions.
    const enrichment = await enricher.enrich({ podId: event.podId, namespace: event.namespace });
    const podContext = enrichment.status === "present" ? enrichment.context ?? null : null;

    let classification: ThreatClassification;
    let inputs: ThreatAssessment["inputs"];
    let contextAvailable = true;

    if (podContext === null) {
      // Context missing or stale: classify with highest-risk defaults (right for alerting) and
      // mark the context unavailable so the planner withholds disruptive actions.
      classification = classifyThreatWithDefaults({});
      inputs = HIGH_RISK_DEFAULTS;
      contextAvailable = false;
    } else {
      classification = classifyThreat(podContext);
      const score = anomalyScoreOf(podContext) ?? 1.0;
      inputs = {
        namespaceClassification: podContext.namespaceClassification,
        serviceCriticality: podContext.serviceCriticality,
        anomalyScore: score,
        davisAnomalyScore: score,
      };
    }

    const endTime = now();
    const assessmentLatencyMs = endTime.getTime() - startTime.getTime();

    return {
      assessmentId: generateId(),
      accessEventId: event.eventId,
      classification,
      inputs,
      assessmentTimestamp: endTime.toISOString(),
      assessmentLatencyMs,
      contextAvailable,
      contextStatus: enrichment.status,
      contextSource: enrichment.source,
    };
  }

  return { assessThreat };
}
