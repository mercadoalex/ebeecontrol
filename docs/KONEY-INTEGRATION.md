# eBeeControl — Koney Integration

## What is Koney?

[Koney](https://github.com/dynatrace-oss/koney) is a **Dynatrace open-source Kubernetes operator** for automated cyber deception. It was developed by Dynatrace Research and published as an academic paper at EuroS&P 2025.

Koney enables you to define **DeceptionPolicy** custom resources that describe what honeytokens to deploy, where to place them, and how to monitor them — all as code.

**Status legend:** 🟢 implemented and verified · 🟡 partial or unverified · ⚪ planned, not in the code today.

> **Today's state (🟡/⚪):** eBeeControl does **not** create `DeceptionPolicy` resources yet. There is no code
> in `src/` that does (⚪). What the agent runs today is its own deployer (`src/koney/k8s-deployer.ts`). This
> document describes the target integration. The wedge plan tracks it as milestone M2 in
> [`WEDGE-E2E.md`](WEDGE-E2E.md).

> **License (AGPL-3.0):** Koney is AGPL-3.0. eBeeControl integrates **only through its CRDs**. We never copy,
> import or vendor Koney code, and we do not bundle it in our image or chart. Koney is installed separately.

**Repository:** https://github.com/dynatrace-oss/koney

---

## Why Koney Instead of Our Custom k8s-deployer.ts?

Our project initially included a custom `src/koney/k8s-deployer.ts`. Today it only creates a Kubernetes Secret per honeytoken (🟡: it does not mount it into the pod). The comparison below is the **target** with Koney, not what is wired today (⚪). Items marked *(unverified)* are not confirmed against Koney's README.

| Aspect | Custom k8s-deployer.ts | Koney Operator |
|--------|----------------------|----------------|
| **Deployment method** | Creates raw K8s Secrets via API | Uses DeceptionPolicy CRDs (declarative) |
| **Rotation** | Manual — no automatic rotation | README says it automates rotation, but the CRD has no schedule field *(unverified)* |
| **Teardown** | Manual cleanup on decommission | Automatic cleanup when policy is deleted |
| **eBPF monitoring** | Separate Tetragon setup required | Koney generates the Tetragon `TracingPolicy`. Tetragon (1.6+) must still be installed |
| **Alert forwarding** | Custom code to forward events | Koney detects, logs and forwards alerts. Dynatrace delivery is *unverified* |
| **Deception-as-code** | Imperative API calls | Declarative YAML policies (GitOps-friendly) |
| **Maintenance** | We maintain the deployment logic | Dynatrace maintains the operator |
| **Research-backed** | Ad-hoc implementation | Peer-reviewed academic research (EuroS&P 2025) |
| **Community** | Just us | Dynatrace OSS community |

---

## How eBeeControl Uses Koney

eBeeControl is the **intelligence layer on top of Koney**. The relationship is:

```
┌─────────────────────────────────────────────────────────────────┐
│                    eBeeControl (Our Agent)                        │
│                                                                 │
│  "The Brain" — Decides WHAT to do                               │
│                                                                 │
│  • WHERE to place honeytokens (Gemini + Gemini Enterprise Agent Platform)              │
│  • HOW to classify threats (Davis AI context)                   │
│  • WHAT response to execute (pod isolation, IP block)           │
│  • WHY it happened (Gemini forensic reports)                    │
│  • HOW to improve (Gemini Enterprise Agent Platform adaptive learning)                 │
└────────────────────────────────┬────────────────────────────────┘
                                 │
                                 │ Creates/updates DeceptionPolicy CRDs  (⚪ planned, M2)
                                 │
                                 ▼
┌─────────────────────────────────────────────────────────────────┐
│                    Koney (Dynatrace OSS Operator)                 │
│                                                                 │
│  "The Hands" — Executes the deployment                          │
│                                                                 │
│  • Deploys honeytokens into pods (secrets, files, credentials)  │
│  • Rotates honeytokens (unverified, see table above)            │
│  • Generates the Tetragon TracingPolicy that monitors access    │
│  • Logs and forwards its own alerts                             │
│  • Cleans up when policies are removed                          │
└─────────────────────────────────────────────────────────────────┘
```

---

## The DeceptionPolicy CRD

Koney introduces a cluster-scoped custom resource called `DeceptionPolicy`. The shape below is taken from the
[Koney README](https://github.com/dynatrace-oss/koney) (`main`, v0.3.0 when checked). Koney describes itself as an
early-stage research project whose API may change without notice, so pin the version.

**eBeeControl does not create this resource yet (⚪).** The example is what M2 will generate, based on Gemini's placement decisions.

```yaml
apiVersion: research.dynatrace.com/v1alpha1
kind: DeceptionPolicy
metadata:
  name: ebeecontrol-payment-pod   # cluster-scoped: no namespace
  labels:
    app.kubernetes.io/managed-by: ebeecontrol
spec:
  traps:
    - filesystemHoneytoken:
        filePath: /run/secrets/koney/service_token   # absolute path to a file
        fileContent: "someverysecrettoken"
        readOnly: true
      # Which pods and containers receive the trap
      match:
        any:
          - resources:
              namespaces:
                - production
              selector:
                matchLabels:
                  app: payment-gateway
              containerSelector: "regex:.*"
      # How the trap is placed: volumeMount (default) or containerExec
      decoyDeployment:
        strategy: containerExec
      # How access is monitored: tetragon (default), kive or none
      captorDeployment:
        strategy: tetragon
```

Notes:

- `apiVersion` is `research.dynatrace.com/v1alpha1`. An earlier version of this document used
  `deception.dynatrace.com`, `honeytokens`, `podSelector`, `monitoring` and `rotation`. Those fields are not in
  Koney's README and were removed.
- The only trap type documented in the README is `filesystemHoneytoken` (`filePath`, `fileContent`, `readOnly`).
  Koney has no `type: secret` trap and no per-trap rotation schedule in the documented CRD *(unverified beyond the README)*.
- Policy-level fields: `strictValidation` (default `true`) and `mutateExisting` (default `true`). With
  `mutateExisting: true`, existing workloads may restart.
- Tetragon `TracingPolicy` objects created by Koney do not filter by namespace, so they see pods in all namespaces.
- Status is reported in `status.conditions` (`ResourceFound`, `PolicyValid`, `DecoysDeployed`, `CaptorsDeployed`).
- **Not verified:** behavior on a real cluster (planned in M1/M2 of the wedge plan) and the exact Koney version to pin.

---

## Advantages for the Hackathon

Using Koney gives us significant advantages in the judging criteria:

### 1. Technological Implementation
- We're integrating with a **real Dynatrace open-source project** (not reinventing the wheel)
- Shows proper use of Kubernetes operators and CRDs
- Demonstrates understanding of the Dynatrace ecosystem

### 2. Design
- **Separation of concerns**: eBeeControl = brain, Koney = hands
- Declarative deception-as-code (GitOps compatible)
- Clean architecture — each component does one thing well

### 3. Potential Impact
- Koney is already research-validated (EuroS&P 2025 paper)
- eBeeControl adds the missing intelligence layer that Koney doesn't have
- Together they form a complete autonomous deception system

### 4. Quality of the Idea
- We're not just using Koney — we're **extending it with AI**
- Koney deploys traps; eBeeControl decides where, learns from outcomes, and responds autonomously
- This is the first system to combine Koney + Gemini + Gemini Enterprise Agent Platform

---

## What Koney Does vs What eBeeControl Does

| Capability | Koney | eBeeControl |
|-----------|-------|-------------|
| Deploy honeytokens | 🟡 (via `DeceptionPolicy`, not tested here) | 🟡 Own Secret-based deployer today. Delegation to Koney is ⚪ |
| Rotate honeytokens | 🟡 (README claims it, unverified) | ⚪ Not implemented |
| Detect access (eBPF) | 🟡 (needs Tetragon) | 🟡 `TetragonClient` runs in simulation mode |
| Forward alerts to Dynatrace | 🟡 (unverified) | 🟡 Own Dynatrace client |
| **Decide WHERE to place traps** | ❌ | 🟡 (Gemini + Gemini Enterprise Agent Platform) |
| **Classify threat severity** | ❌ | 🟡 (Davis AI context) |
| **Autonomous response** | ❌ | 🟡 (pod isolation, IP block) |
| **Generate forensic reports** | ❌ | 🟡 (Gemini AI) |
| **Learn from incidents** | ❌ | 🟡 (Gemini Enterprise Agent Platform) |
| **Adaptive placement** | ❌ | 🟡 (model improves over time) |
| **Full operational dashboard** | ❌ | 🟡 (Dynatrace tiles) |

The 🟡 marks in the eBeeControl column mean code exists but has not been verified end to end on a real cluster. Pod isolation is 🟡 (no undo yet); see [`WEDGE-E2E.md`](WEDGE-E2E.md).

**Key insight:** Koney is a powerful deployment tool, but it has no intelligence. It doesn't know WHERE to put traps, HOW to respond to detections, or HOW to improve over time. That's what eBeeControl adds.

---

## Integration Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                    eBeeControl Agent                              │
│                                                                 │
│  1. Query Dynatrace → "Which services are high-risk?"           │
│  2. Ask Gemini → "What's the best placement strategy?"          │
│  3. (⚪ planned) Create DeceptionPolicy CRD → Koney deploys     │
│  4. Tetragon detects access → event reaches the agent           │
│  5. eBeeControl receives alert → Classify + Respond + Report    │
│  6. Submit outcome to Gemini Enterprise Agent Platform → Model improves                │
└─────────────────────────────────────────────────────────────────┘
```

---

## Current Implementation Status

Legend: 🟢 implemented and verified · 🟡 partial or unverified · ⚪ planned, no code today.

| Component | Status | Notes |
|-----------|--------|-------|
| eBeeControl agent (TypeScript) | 🟡 | Code and unit tests exist. Not verified end to end on a real cluster |
| Custom `k8s-deployer.ts` | 🟡 | Used when `KUBERNETES_SERVICE_HOST` is set (`src/index.ts`). Creates a Secret per honeytoken. It does not mount it into the pod |
| Creating `DeceptionPolicy` resources | ⚪ | No code in `src/` creates them. Planned as M2 in [`WEDGE-E2E.md`](WEDGE-E2E.md) |
| Koney installed on cluster | ⚪ | Manual and outside this repo. Install with Koney's own Helm chart (`oci://ghcr.io/dynatrace-oss/koney/charts/koney`, see Koney's README). Version to pin: not decided |
| Real Tetragon events | ⚪ | `TetragonClient` runs in simulation mode. Planned as M1/M3 |

What the code does today:

1. **In a cluster** (`KUBERNETES_SERVICE_HOST` set): the agent uses `createK8sDeployer()`, which creates Kubernetes Secrets. It does not use Koney.
2. **Outside a cluster** (demo/testing): the agent uses the simulated deployer `createKoneyDeployer()` (`src/koney/deployer.ts`), which does not touch Kubernetes.

The target with Koney (⚪) replaces the custom deployer. Koney is consumed only through its CRDs (AGPL-3.0, see above).

---

Made with ❤️ by Alex
