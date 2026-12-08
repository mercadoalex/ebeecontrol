import { PodContext } from "../types/index";
import {
  ContextCapabilities,
  ContextEnricher,
  ContextEnrichment,
  ContextSubject,
} from "./enricher";

/** The legacy single-method provider shape (implemented by DynatraceClient). */
export interface PodContextSource {
  getPodContext(podId: string, namespace: string): Promise<PodContext | null>;
}

export interface AdapterOptions {
  /** Context older than this (when the source reports observedAt) is "stale". Default 5 minutes. */
  maxAgeMs?: number;
  now?: () => Date;
}

const DEFAULT_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * Returns the anomaly score of a context, accepting the deprecated Dynatrace-specific name.
 */
export function anomalyScoreOf(
  ctx: Partial<Pick<PodContext, "anomalyScore" | "davisAnomalyScore">>
): number | undefined {
  return ctx.anomalyScore ?? ctx.davisAnomalyScore;
}

/**
 * True when a value received from a remote source has the shape the classifier relies on.
 * A malformed answer must never count as "present": it would feed arbitrary values into a
 * decision that can isolate a pod.
 */
export function isWellFormedPodContext(value: unknown): value is PodContext {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const score = anomalyScoreOf(v as Partial<PodContext>);
  return (
    (v.namespaceClassification === "production" || v.namespaceClassification === "non-production") &&
    typeof v.serviceCriticality === "number" &&
    Number.isInteger(v.serviceCriticality) &&
    v.serviceCriticality >= 1 &&
    v.serviceCriticality <= 5 &&
    typeof score === "number" &&
    Number.isFinite(score) &&
    score >= 0 &&
    score <= 1
  );
}

/**
 * Adapts any `getPodContext` source (for example DynatraceClient) to a ContextEnricher.
 * Null, errors, malformed data and data older than maxAgeMs are never reported as "present".
 */
export function enricherFromPodContextSource(
  name: string,
  source: PodContextSource,
  capabilities: ContextCapabilities,
  options: AdapterOptions = {}
): ContextEnricher {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = options.now ?? (() => new Date());

  return {
    name,
    capabilities,
    async enrich(subject: ContextSubject): Promise<ContextEnrichment> {
      let raw: unknown;
      try {
        raw = await source.getPodContext(subject.podId, subject.namespace);
      } catch {
        return { status: "missing", source: name, reason: "context lookup failed" };
      }
      if (raw === null || raw === undefined) {
        return { status: "missing", source: name, reason: "no context returned" };
      }
      if (!isWellFormedPodContext(raw)) {
        return { status: "missing", source: name, reason: "context was malformed" };
      }

      const context: PodContext = { ...raw, anomalyScore: anomalyScoreOf(raw) };
      const observedAt = (raw as { observedAt?: unknown }).observedAt;
      if (typeof observedAt === "string") {
        const t = Date.parse(observedAt);
        if (Number.isNaN(t)) {
          return { status: "missing", source: name, reason: "context timestamp was malformed" };
        }
        if (now().getTime() - t > maxAgeMs) {
          return { status: "stale", context, source: name, observedAt, reason: "context is older than the freshness limit" };
        }
        return { status: "present", context, source: name, observedAt };
      }
      return { status: "present", context, source: name };
    },
  };
}

/**
 * The enricher to use when none is configured. It never supplies context, so classification uses
 * worst-case defaults and disruptive actions are withheld for a person to decide.
 */
export const noContextEnricher: ContextEnricher = {
  name: "none",
  capabilities: { anomalyScore: false, serviceCriticality: false, namespaceClassification: false },
  async enrich(): Promise<ContextEnrichment> {
    return { status: "missing", source: "none", reason: "no context provider is configured" };
  },
};
