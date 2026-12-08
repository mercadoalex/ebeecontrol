# Context providers (vendor-neutral)

Threat classification needs three facts about the pod that touched a honeytoken: its service
criticality, whether its namespace is production, and an anomaly score. They can come from Dynatrace,
Datadog, Splunk, Prometheus, a CMDB or a file. The agent depends on the `ContextEnricher` interface
(`src/context/enricher.ts`), not on a vendor. This follows
[ADR 0001 in titanops](https://github.com/mercadoalex/titanops/blob/main/docs/adr/0001-vendor-neutral-integration.md).

## Contract

`enrich({ podId, namespace })` returns a status, never throws:

| Status | Meaning | Effect |
|---|---|---|
| `present` | Fresh and well formed. | Classification uses it. Disruptive actions are allowed (subject to the other guards). |
| `stale` | Source reports `observedAt` older than the freshness limit (default 5 min). | Worst-case classification for alerting. Pod isolation and IP block are **withheld** for a person to decide. |
| `missing` | Unavailable, timed out, malformed, or no provider configured. | Same as stale. |

The status and source name are recorded on the assessment (`contextStatus`, `contextSource`) and the
withheld reason names them, for example `pod context unavailable (stale from dynatrace)`.

Safety does not depend on a vendor name. A remote answer that is not well formed (criticality outside
1 to 5, score outside 0 to 1, unknown namespace class, wrong types) is `missing`, never `present`.

## Built in

- `dynatraceContextEnricher(client)`: adapter over `DynatraceClient.getPodContext`. This is the default,
  so behavior with Dynatrace is unchanged apart from the validation above.
- `noContextEnricher`: always `missing`. With it the agent runs without any vendor, and every
  disruptive action is withheld. Use it for demos and for sites that decide manually.
- `enricherFromPodContextSource(name, source, capabilities, options)`: wraps anything with a
  `getPodContext(podId, namespace)` method.

## Add another source

Implement `ContextEnricher` (or wrap a `getPodContext` function) and pass it as
`WorkflowDependencies.contextEnricher`. Return `anomalyScore` (0 to 1). Declare `capabilities` honestly:
a source with no anomaly score should leave `anomalyScore: false` and the classifier treats the score as
worst case.

## Renamed field

`davisAnomalyScore` is now `anomalyScore`. The old name is still read, and reports and assessments still
carry both for one release. Remove `davisAnomalyScore` consumers before then.

## Not done

Dynatrace is still used for access-event ingestion, event broadcast and forensic report submission
(`src/dynatrace-ingestion`, `src/dynatrace`). Only the context lookup is decoupled. Those become
`Source` and `Sink` adapters in later steps. No Datadog or Splunk context adapter exists yet.
