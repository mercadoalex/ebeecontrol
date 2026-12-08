/**
 * Real Kubernetes Response Actions
 *
 * Pod isolation and ingress blocking with NetworkPolicy, using @kubernetes/client-node.
 *
 * How a pod is targeted
 * ---------------------
 * The pod is read first, then given a unique label (`ebeecontrol.io/isolation-id`), and a
 * NetworkPolicy selects exactly that label. This isolates one pod, whatever kind of
 * workload owns it. The earlier version selected `statefulset.kubernetes.io/pod-name`, a
 * label only StatefulSet pods carry, in a hard-coded namespace, so for most pods the policy
 * matched nothing while the action was logged as a success.
 *
 * The result is checked: the label must be present on the pod after the policy exists,
 * otherwise the action fails. A NetworkPolicy only takes effect if the cluster's network
 * plugin enforces them (Calico, Cilium, and similar); that cannot be detected from here.
 *
 * Safety
 * ------
 * Every action passes through a ResponseGuard (see response-guard.ts): dry-run by default,
 * protected namespaces, cooldown and an hourly cap. A refusal throws ResponseSkippedError.
 */

import * as k8s from '@kubernetes/client-node';
import { createHash } from 'crypto';
import {
  ResponseGuard,
  ResponseMode,
  ResponseSkippedError,
  parseResponseMode,
} from './response-guard';

/** Label put on the target pod. A NetworkPolicy selects on it. */
export const ISOLATION_LABEL = 'ebeecontrol.io/isolation-id';

/** The slice of the Kubernetes API this module uses. Injectable for tests. */
export interface K8sResponseApis {
  core: Pick<k8s.CoreV1Api, 'readNamespacedPod' | 'patchNamespacedPod'>;
  networking: Pick<k8s.NetworkingV1Api, 'createNamespacedNetworkPolicy' | 'readNamespacedNetworkPolicy'>;
}

export interface K8sResponseOptions {
  /** Defaults to EBEECONTROL_RESPONSE_MODE, then "dry-run". */
  mode?: ResponseMode;
  /** Added to the built-in protected namespaces. Defaults to EBEECONTROL_PROTECTED_NAMESPACES (comma separated). */
  protectedNamespaces?: string[];
  /** Use a prepared guard instead of building one (tests). */
  guard?: ResponseGuard;
  /** Use prepared API clients instead of loading a kubeconfig (tests). */
  apis?: K8sResponseApis;
}

type ActionKind = 'isolate' | 'block';

/** Stable id for a pod, safe as a label value and a resource name suffix. */
export function isolationId(namespace: string, pod: string): string {
  return createHash('sha256').update(`${namespace}/${pod}`).digest('hex').slice(0, 16);
}

function statusCode(error: unknown): number | undefined {
  const e = error as { code?: number; statusCode?: number; response?: { status?: number } };
  return e?.code ?? e?.statusCode ?? e?.response?.status;
}

function isAlreadyExists(error: unknown): boolean {
  const e = error as { body?: { reason?: string } | string };
  if (statusCode(error) === 409) return true;
  if (typeof e?.body === 'object' && e.body?.reason === 'AlreadyExists') return true;
  return typeof e?.body === 'string' && e.body.includes('AlreadyExists');
}

function buildApis(): K8sResponseApis {
  const kc = new k8s.KubeConfig();
  try {
    kc.loadFromCluster();
  } catch {
    kc.loadFromDefault();
  }
  return { core: kc.makeApiClient(k8s.CoreV1Api), networking: kc.makeApiClient(k8s.NetworkingV1Api) };
}

/**
 * Creates the Kubernetes response actions.
 *
 * Both actions take the pod name and its namespace. They resolve (return) only when the
 * cluster was changed and the change was verified. They throw ResponseSkippedError when the
 * guard refuses or the pod is gone, and any other Error when something failed.
 */
export function createK8sResponseActions(options: K8sResponseOptions = {}) {
  const guard =
    options.guard ??
    new ResponseGuard({
      mode: options.mode ?? parseResponseMode(process.env.EBEECONTROL_RESPONSE_MODE),
      protectedNamespaces:
        options.protectedNamespaces ??
        (process.env.EBEECONTROL_PROTECTED_NAMESPACES ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
    });

  // Build the API clients only when an action actually runs, so dry-run needs no cluster access.
  let apis: K8sResponseApis | undefined = options.apis;
  const getApis = () => (apis ??= buildApis());

  async function apply(kind: ActionKind, namespace: string, pod: string): Promise<void> {
    guard.check(namespace, pod, kind);

    const { core, networking } = getApis();
    const id = isolationId(namespace, pod);

    // 1. The pod must exist and not be going away.
    let found: k8s.V1Pod;
    try {
      found = await core.readNamespacedPod({ name: pod, namespace });
    } catch (error) {
      if (statusCode(error) === 404) {
        throw new ResponseSkippedError(`pod ${namespace}/${pod} no longer exists`);
      }
      throw error;
    }
    if (found.metadata?.deletionTimestamp) {
      throw new ResponseSkippedError(`pod ${namespace}/${pod} is already terminating`);
    }

    // 2. Give the pod a unique label. Merge patch adds the label without touching others.
    await core.patchNamespacedPod(
      { name: pod, namespace, body: { metadata: { labels: { [ISOLATION_LABEL]: id } } } },
      k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch)
    );

    // 3. The policy selects only that label.
    const policyName = `ebeecontrol-${kind === 'isolate' ? 'isolate' : 'block'}-${id}`;
    const policy: k8s.V1NetworkPolicy = {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: {
        name: policyName,
        namespace,
        labels: {
          'app.kubernetes.io/managed-by': 'ebeecontrol',
          'ebeecontrol.io/action': kind === 'isolate' ? 'pod-isolation' : 'ingress-block',
          [ISOLATION_LABEL]: id,
        },
        // Pod names can exceed the 63 character label limit, so the target goes in annotations.
        annotations: {
          'ebeecontrol.io/target-pod': pod,
          'ebeecontrol.io/target-namespace': namespace,
        },
      },
      spec: {
        podSelector: { matchLabels: { [ISOLATION_LABEL]: id } },
        policyTypes: kind === 'isolate' ? ['Ingress', 'Egress'] : ['Ingress'],
        ingress: [],
        ...(kind === 'isolate' ? { egress: [] } : {}),
      },
    };

    try {
      await networking.createNamespacedNetworkPolicy({ namespace, body: policy });
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      // Accept an existing policy only if it is ours and for this pod. A name collision with
      // something else must not be reported as an isolation.
      const existing = await networking.readNamespacedNetworkPolicy({ name: policyName, namespace });
      const ours =
        existing.metadata?.labels?.['app.kubernetes.io/managed-by'] === 'ebeecontrol' &&
        existing.metadata?.annotations?.['ebeecontrol.io/target-pod'] === pod;
      if (!ours) {
        throw new Error(`NetworkPolicy ${namespace}/${policyName} exists but was not created for pod ${pod}`);
      }
    }

    // 4. Verify: the pod must carry the label the policy selects on.
    const after = await core.readNamespacedPod({ name: pod, namespace });
    if (after.metadata?.labels?.[ISOLATION_LABEL] !== id) {
      throw new Error(`isolation not verified: pod ${namespace}/${pod} does not carry ${ISOLATION_LABEL}`);
    }

    guard.record(namespace, pod, kind);
    console.log(`[K8s] ${kind === 'isolate' ? 'Isolated' : 'Blocked ingress to'} pod ${namespace}/${pod} (policy ${policyName})`);
  }

  return {
    /** The guard in use (mode, protected namespaces, limits). */
    guard,

    /** Cuts the pod off from ingress and egress. */
    async isolatePod(podId: string, namespace: string): Promise<void> {
      await apply('isolate', namespace, podId);
    },

    /**
     * Blocks all ingress to the pod. This is a pod-level block: it does not filter by
     * source address (a NetworkPolicy cannot know the attacker's address in advance).
     */
    async blockIp(podId: string, namespace: string): Promise<void> {
      await apply('block', namespace, podId);
    },
  };
}
