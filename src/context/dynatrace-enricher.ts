import { DynatraceClient } from "../dynatrace/client";
import { enricherFromPodContextSource, AdapterOptions } from "./adapters";
import { ContextEnricher } from "./enricher";

/** Pod context from the Dynatrace MCP server (service criticality, namespace class, Davis score). */
export function dynatraceContextEnricher(
  client: Pick<DynatraceClient, "getPodContext">,
  options?: AdapterOptions
): ContextEnricher {
  return enricherFromPodContextSource(
    "dynatrace",
    client,
    { anomalyScore: true, serviceCriticality: true, namespaceClassification: true },
    options
  );
}
