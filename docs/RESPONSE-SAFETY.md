# Response Safety

eBeeControl can cut a pod off from the network. A wrong or spoofed trigger would take down a
production workload, so response actions are safe by default and every refusal is visible.

## Modes

| Mode | Behavior |
|---|---|
| `dry-run` (default) | Decides and reports. Never changes the cluster. |
| `enforce` | Isolates pods, subject to the checks below. |

Set with `EBEECONTROL_RESPONSE_MODE` (Helm: `response.mode`). Any other value is a startup error.

## What happens to a pod

1. The guard checks the request (below). A refusal is recorded as **skipped** with the reason.
2. The pod is read. If it no longer exists or is terminating, the action is **skipped**.
3. The pod gets a unique label, `ebeecontrol.io/isolation-id`. A NetworkPolicy selects only that label, so exactly one pod is isolated, whatever kind of workload owns it.
4. The result is verified: the label must be on the pod afterwards. If not, the action **fails**.

Isolation denies all ingress and egress. "Block" denies ingress only (a NetworkPolicy cannot filter by an attacker address it does not know in advance).

NetworkPolicies take effect only if the cluster's network plugin enforces them (Calico, Cilium, and similar). eBeeControl cannot detect this.

## Checks (enforce mode)

| Check | Rule |
|---|---|
| Namespace known | An event without a namespace is refused. The old code assumed `default`. |
| Valid names | Pod and namespace must be valid Kubernetes names. |
| Protected namespaces | `kube-system`, `kube-public`, `kube-node-lease`, the release namespace, and `response.protectedNamespaces` are never isolated, in either mode. |
| Cooldown | The same kind of action on the same pod is refused for 15 minutes. Isolating then blocking one pod (two steps of one response) is allowed. |
| Rate limit | At most 10 actions per rolling hour. |

## Results

Each action is recorded as `success`, `failure`, or `skipped`.

- `success`: the cluster was changed and the change was verified.
- `skipped`: deliberately not done (dry-run, a check refused it, the pod is gone). Not retried, not a critical failure. The response counts as **not contained**, and the forensic report says a person must decide.
- `failure`: something went wrong. Retried 3 times, then a critical alert.

## When Dynatrace context is unavailable

Classification then uses worst-case defaults (production, criticality 5), which is right for alerting. The assessment carries `contextAvailable: false`, and the plan **withholds isolation and blocking**: an outage of the context service must not isolate whatever triggered an event. Withheld actions are written to the audit log and raised as an alert for a person to decide. Honeytoken deployment still happens.

## Permissions

The chart grants cluster-wide **read** only (pods, services, namespaces). It never grants read access to Secrets. Write access is granted per namespace, only for `rbac.targetNamespaces` (empty by default, meaning no writes):

- Secrets: `create`, `delete` (honeytoken decoys)
- Pods: `patch` (the isolation label)
- NetworkPolicies: `create`, `get`

`kube-system`, `kube-public` and `kube-node-lease` are refused at install time.

## Undoing an isolation

There is no automatic release. Delete the policy:

```bash
kubectl delete networkpolicy -n <namespace> -l app.kubernetes.io/managed-by=ebeecontrol
```

Optionally remove the pod label: `kubectl label pod <pod> -n <namespace> ebeecontrol.io/isolation-id-`.

## Reports

Forensic reports contain pod names, namespaces, process paths and incident details. Gists are **secret** by default (unlisted, not private: anyone with the link can read them). Use `publishToGist(..., { public: true })` only for demo data.

## Not covered yet

- The response path is not connected to a live Tetragon stream (the Tetragon client is simulated), so nothing in a running agent triggers these actions yet.
- Honeytoken Secrets are created but not mounted where Tetragon watches, and their content contains obvious `DECOY` markers.
- No automatic undo, and no human approval step.
- CI deploys with `terraform apply -auto-approve` on push to `main`, and ignores deploy failures (`continue-on-error`).
