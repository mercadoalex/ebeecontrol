import { describe, it, expect, vi } from "vitest";
import {
  anomalyScoreOf,
  enricherFromPodContextSource,
  isWellFormedPodContext,
  noContextEnricher,
} from "./adapters";
import { dynatraceContextEnricher } from "./dynatrace-enricher";
import { createThreatAssessmentWorkflow } from "../agent/threat-assessment-workflow";
import { classifyThreat, classifyThreatWithDefaults } from "../agent/threat-classifier";
import { generateResponsePlan } from "../agent/response-planner";
import { ContextEnricher, ContextEnrichment } from "./enricher";
import { AccessEvent, PodContext } from "../types/index";

const caps = { anomalyScore: true, serviceCriticality: true, namespaceClassification: true };
const goodCtx: PodContext = {
  namespace: "prod",
  namespaceClassification: "non-production",
  serviceCriticality: 2,
  anomalyScore: 0.1,
  anomalyWindowMinutes: 10,
};
const event = { eventId: "e1", podId: "pod-1", namespace: "prod" } as AccessEvent;
const NOW = new Date("2026-12-08T12:00:00Z");

function workflowWith(enricher?: ContextEnricher) {
  return createThreatAssessmentWorkflow({
    contextEnricher: enricher,
    classifyThreat,
    classifyThreatWithDefaults,
    generateId: () => "a1",
    now: () => NOW,
  });
}
const fixed = (e: ContextEnrichment): ContextEnricher => ({ name: "fixed", capabilities: caps, enrich: async () => e });

describe("anomalyScoreOf", () => {
  it("prefers the neutral name and accepts the deprecated Dynatrace one", () => {
    expect(anomalyScoreOf({ anomalyScore: 0.2, davisAnomalyScore: 0.9 })).toBe(0.2);
    expect(anomalyScoreOf({ davisAnomalyScore: 0.9 })).toBe(0.9);
    expect(anomalyScoreOf({})).toBeUndefined();
  });
});

describe("isWellFormedPodContext", () => {
  it("accepts a valid context with either score name", () => {
    expect(isWellFormedPodContext(goodCtx)).toBe(true);
    const { anomalyScore, ...rest } = goodCtx;
    expect(isWellFormedPodContext({ ...rest, davisAnomalyScore: 0.4 })).toBe(true);
  });
  it.each([
    ["null", null],
    ["a string", "ctx"],
    ["unknown namespace class", { ...goodCtx, namespaceClassification: "prod" }],
    ["criticality 0", { ...goodCtx, serviceCriticality: 0 }],
    ["criticality 6", { ...goodCtx, serviceCriticality: 6 }],
    ["fractional criticality", { ...goodCtx, serviceCriticality: 2.5 }],
    ["string criticality", { ...goodCtx, serviceCriticality: "2" }],
    ["score above 1", { ...goodCtx, anomalyScore: 1.01 }],
    ["negative score", { ...goodCtx, anomalyScore: -0.1 }],
    ["NaN score", { ...goodCtx, anomalyScore: NaN }],
    ["no score", { ...goodCtx, anomalyScore: undefined }],
  ])("rejects %s", (_n, v) => {
    expect(isWellFormedPodContext(v)).toBe(false);
  });
});

describe("enricherFromPodContextSource", () => {
  const make = (get: () => Promise<unknown>, opts = {}) =>
    enricherFromPodContextSource("src", { getPodContext: get as never }, caps, { now: () => NOW, ...opts });

  it("is present for a good context and normalizes the score name", async () => {
    const r = await make(async () => ({ ...goodCtx, anomalyScore: undefined, davisAnomalyScore: 0.3 })).enrich({ podId: "p", namespace: "n" });
    expect(r.status).toBe("present");
    expect(r.context?.anomalyScore).toBe(0.3);
    expect(r.source).toBe("src");
  });
  it("is missing for null, a thrown error, and malformed data, with no secrets in the reason", async () => {
    for (const get of [async () => null, async () => { throw new Error("token=SECRET"); }, async () => ({ junk: 1 })]) {
      const r = await make(get).enrich({ podId: "p", namespace: "n" });
      expect(r.status).toBe("missing");
      expect(r.context).toBeUndefined();
      expect(r.reason).toBeTruthy();
      expect(r.reason).not.toContain("SECRET");
    }
  });
  it("is stale when observedAt is older than the limit, present when fresh, missing when unparsable", async () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    const stale = await make(async () => ({ ...goodCtx, observedAt: at(6 * 60_000) })).enrich({ podId: "p", namespace: "n" });
    expect(stale.status).toBe("stale");
    expect(stale.context).toBeDefined();
    const fresh = await make(async () => ({ ...goodCtx, observedAt: at(60_000) })).enrich({ podId: "p", namespace: "n" });
    expect(fresh.status).toBe("present");
    const bad = await make(async () => ({ ...goodCtx, observedAt: "yesterday" })).enrich({ podId: "p", namespace: "n" });
    expect(bad.status).toBe("missing");
    const custom = await make(async () => ({ ...goodCtx, observedAt: at(60_000) }), { maxAgeMs: 30_000 }).enrich({ podId: "p", namespace: "n" });
    expect(custom.status).toBe("stale");
  });
});

describe("dynatraceContextEnricher", () => {
  it("is named dynatrace and declares all capabilities", async () => {
    const getPodContext = vi.fn().mockResolvedValue(goodCtx);
    const e = dynatraceContextEnricher({ getPodContext });
    expect(e.name).toBe("dynatrace");
    expect(e.capabilities).toEqual(caps);
    expect((await e.enrich({ podId: "p", namespace: "n" })).status).toBe("present");
    expect(getPodContext).toHaveBeenCalledWith("p", "n");
  });
});

describe("assessment with a context enricher", () => {
  it("uses present context and records status and source", async () => {
    const a = await workflowWith(fixed({ status: "present", context: goodCtx, source: "fixed" })).assessThreat(event);
    expect(a.classification).toBe("low");
    expect(a.contextAvailable).toBe(true);
    expect(a.contextStatus).toBe("present");
    expect(a.contextSource).toBe("fixed");
    expect(a.inputs.anomalyScore).toBe(0.1);
  });

  it("does not let stale context drive a decision: worst-case classification, disruptive actions withheld", async () => {
    const a = await workflowWith(fixed({ status: "stale", context: goodCtx, source: "fixed" })).assessThreat(event);
    expect(a.classification).toBe("critical");
    expect(a.contextAvailable).toBe(false);
    expect(a.contextStatus).toBe("stale");
    const plan = generateResponsePlan(a, { namespace: "prod", podId: "pod-1" });
    expect(plan.actions.map((x) => x.actionType)).toEqual(["additional_honeytokens"]);
    expect(plan.withheld?.map((w) => w.actionType).sort()).toEqual(["ip_block", "pod_isolation"]);
    expect(plan.withheld?.[0].reason).toContain("stale from fixed");
  });

  it("with no enricher configured, withholds disruptive actions (works without any vendor)", async () => {
    const a = await workflowWith(undefined).assessThreat(event);
    expect(a.contextAvailable).toBe(false);
    expect(a.contextSource).toBe("none");
    const plan = generateResponsePlan(a, { namespace: "prod", podId: "pod-1" });
    expect(plan.actions.some((x) => x.actionType === "pod_isolation")).toBe(false);
    expect(plan.withheld?.length).toBe(2);
  });

  it("an enricher that violates its contract by returning present with no context is treated as missing", async () => {
    const a = await workflowWith(fixed({ status: "present", source: "fixed" })).assessThreat(event);
    expect(a.contextAvailable).toBe(false);
  });

  it("works with a non-Dynatrace enricher that uses the neutral score", async () => {
    const datadogLike: ContextEnricher = {
      name: "datadog",
      capabilities: { anomalyScore: true, serviceCriticality: true, namespaceClassification: false },
      enrich: async () => ({
        status: "present",
        source: "datadog",
        context: { ...goodCtx, namespaceClassification: "production", serviceCriticality: 3, anomalyScore: 0.85 },
      }),
    };
    const a = await workflowWith(datadogLike).assessThreat(event);
    expect(a.classification).toBe("critical"); // production and score > 0.8
    expect(a.contextSource).toBe("datadog");
    const plan = generateResponsePlan(a, { namespace: "prod", podId: "pod-1" });
    expect(plan.actions.some((x) => x.actionType === "pod_isolation")).toBe(true);
  });
});

describe("noContextEnricher", () => {
  it("is always missing", async () => {
    expect((await noContextEnricher.enrich()).status).toBe("missing");
  });
});

describe("classifier accepts either score name and treats absence as worst case", () => {
  it("uses the neutral name, the deprecated name, and defaults to 1.0", () => {
    const base = { namespace: "n", namespaceClassification: "non-production" as const, serviceCriticality: 1, anomalyWindowMinutes: 10 as const };
    expect(classifyThreat({ ...base, anomalyScore: 0.1 })).toBe("low");
    expect(classifyThreat({ ...base, davisAnomalyScore: 0.1 })).toBe("low");
    expect(classifyThreat({ ...base })).not.toBe("low"); // missing score is not "calm"
    expect(classifyThreatWithDefaults({ anomalyScore: 0.1, namespaceClassification: "non-production", serviceCriticality: 1 })).toBe("low");
  });
});
