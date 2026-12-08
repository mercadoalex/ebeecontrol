/**
 * Vendor-neutral pod context.
 *
 * Threat classification needs a few facts about the pod that triggered a honeytoken: how
 * critical its service is, whether its namespace is production, and how anomalous it looks.
 * Those facts can come from Dynatrace, Datadog, Splunk, Prometheus, a CMDB or a static file.
 * The agent depends only on this interface; each source is an adapter.
 *
 * This is the TypeScript counterpart of the Enricher interface in TitanOps
 * (docs/adr/0001-vendor-neutral-integration.md).
 */

import { PodContext } from "../types/index";

/**
 * How trustworthy the returned context is.
 * - present: fresh and well formed. Safe to base disruptive decisions on.
 * - stale:   older than the enricher's freshness limit. Context is returned for alerting only.
 * - missing: unavailable, timed out, malformed, or no enricher configured.
 *
 * Only "present" allows disruptive actions (pod isolation, IP block).
 */
export type ContextStatus = "present" | "stale" | "missing";

export interface ContextSubject {
  podId: string;
  namespace: string;
}

export interface ContextEnrichment {
  status: ContextStatus;
  /** Set when status is "present" or "stale". Never set when "missing". */
  context?: PodContext;
  /** Name of the enricher that produced this result, for the audit trail. */
  source: string;
  /** When the underlying data was observed (ISO 8601), if the source says. */
  observedAt?: string;
  /** Short human-readable reason when status is not "present". Never contains secrets. */
  reason?: string;
}

/** What an enricher can provide. Features degrade by capability, not by vendor name. */
export interface ContextCapabilities {
  /** Supplies a real anomaly score (otherwise classification uses the worst-case default). */
  anomalyScore: boolean;
  /** Supplies service criticality. */
  serviceCriticality: boolean;
  /** Supplies namespace classification. */
  namespaceClassification: boolean;
}

export interface ContextEnricher {
  readonly name: string;
  readonly capabilities: ContextCapabilities;
  /** Must not throw; failures are reported as status "missing". */
  enrich(subject: ContextSubject): Promise<ContextEnrichment>;
}
