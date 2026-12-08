import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ISOLATION_LABEL, createK8sResponseActions, isolationId, type K8sResponseApis } from './k8s-response';
import { ResponseGuard, ResponseSkippedError } from './response-guard';

// An in-memory stand-in for the Kubernetes API.
interface FakePod {
  name: string;
  namespace: string;
  labels: Record<string, string>;
  deletionTimestamp?: Date;
  ownerKind?: string;
}

function apiError(code: number, reason = ''): Error {
  return Object.assign(new Error(`HTTP ${code}`), { code, body: { reason } });
}

function makeFake(pods: FakePod[], opts: { patchIgnored?: boolean; createError?: Error } = {}) {
  const policies = new Map<string, any>();
  const calls = { read: 0, patch: 0, create: 0, readPolicy: 0 };
  const key = (ns: string, n: string) => `${ns}/${n}`;
  const find = (ns: string, name: string) => pods.find((p) => p.namespace === ns && p.name === name);

  const apis: K8sResponseApis = {
    core: {
      readNamespacedPod: async ({ name, namespace }: any) => {
        calls.read++;
        const pod = find(namespace, name);
        if (!pod) throw apiError(404, 'NotFound');
        return { metadata: { name, namespace, labels: { ...pod.labels }, deletionTimestamp: pod.deletionTimestamp } } as any;
      },
      patchNamespacedPod: async ({ name, namespace, body }: any) => {
        calls.patch++;
        const pod = find(namespace, name);
        if (!pod) throw apiError(404, 'NotFound');
        if (!opts.patchIgnored) Object.assign(pod.labels, body.metadata.labels);
        return {} as any;
      },
    } as any,
    networking: {
      createNamespacedNetworkPolicy: async ({ namespace, body }: any) => {
        calls.create++;
        if (opts.createError) throw opts.createError;
        const k = key(namespace, body.metadata.name);
        if (policies.has(k)) throw apiError(409, 'AlreadyExists');
        policies.set(k, body);
        return body;
      },
      readNamespacedNetworkPolicy: async ({ name, namespace }: any) => {
        calls.readPolicy++;
        const p = policies.get(key(namespace, name));
        if (!p) throw apiError(404, 'NotFound');
        return p;
      },
    } as any,
  };
  return { apis, policies, calls, pods };
}

const guardOf = (extra: object = {}) => new ResponseGuard({ mode: 'enforce', cooldownMs: 0, maxPerHour: 100, ...extra });

describe('createK8sResponseActions', () => {
  let deploymentPod: FakePod;
  beforeEach(() => {
    // A Deployment-owned pod. It has no StatefulSet label, which is what the old code selected on.
    deploymentPod = { name: 'web-5d4f7c8b9-x2x4q', namespace: 'shop', labels: { app: 'web', 'pod-template-hash': '5d4f7c8b9' } };
  });

  it('isolates a Deployment pod: labels exactly that pod and selects on the label', async () => {
    const other = { name: 'web-5d4f7c8b9-zzzzz', namespace: 'shop', labels: { app: 'web', 'pod-template-hash': '5d4f7c8b9' } };
    const fake = makeFake([deploymentPod, other]);
    const actions = createK8sResponseActions({ guard: guardOf(), apis: fake.apis });

    await actions.isolatePod(deploymentPod.name, 'shop');

    const id = isolationId('shop', deploymentPod.name);
    expect(deploymentPod.labels[ISOLATION_LABEL]).toBe(id);
    expect(other.labels[ISOLATION_LABEL]).toBeUndefined(); // the sibling replica is untouched
    const policy = [...fake.policies.values()][0];
    expect(policy.metadata.namespace).toBe('shop'); // not "default"
    expect(policy.spec.podSelector.matchLabels).toEqual({ [ISOLATION_LABEL]: id });
    expect(JSON.stringify(policy)).not.toContain('statefulset.kubernetes.io/pod-name');
    expect(policy.spec.policyTypes).toEqual(['Ingress', 'Egress']);
    expect(policy.spec.ingress).toEqual([]);
    expect(policy.spec.egress).toEqual([]);
    expect(policy.metadata.labels['app.kubernetes.io/managed-by']).toBe('ebeecontrol');
    expect(policy.metadata.annotations['ebeecontrol.io/target-pod']).toBe(deploymentPod.name);
  });

  it('blockIp denies ingress only', async () => {
    const fake = makeFake([deploymentPod]);
    await createK8sResponseActions({ guard: guardOf(), apis: fake.apis }).blockIp(deploymentPod.name, 'shop');
    const policy = [...fake.policies.values()][0];
    expect(policy.spec.policyTypes).toEqual(['Ingress']);
    expect(policy.spec.egress).toBeUndefined();
    expect(policy.metadata.name).toMatch(/^ebeecontrol-block-/);
  });

  it('dry-run changes nothing and never touches the API', async () => {
    const apis = new Proxy({} as K8sResponseApis, {
      get() {
        throw new Error('the API must not be used in dry-run');
      },
    });
    const actions = createK8sResponseActions({ mode: 'dry-run', apis });
    await expect(actions.isolatePod('web-1', 'shop')).rejects.toBeInstanceOf(ResponseSkippedError);
    await expect(actions.blockIp('web-1', 'shop')).rejects.toThrow(/dry-run/);
  });

  it('is dry-run when no mode is configured', () => {
    delete process.env.EBEECONTROL_RESPONSE_MODE;
    expect(createK8sResponseActions({ apis: makeFake([]).apis }).guard.mode).toBe('dry-run');
  });

  it('rejects an invalid EBEECONTROL_RESPONSE_MODE', () => {
    process.env.EBEECONTROL_RESPONSE_MODE = 'yolo';
    try {
      expect(() => createK8sResponseActions({ apis: makeFake([]).apis })).toThrow(/EBEECONTROL_RESPONSE_MODE/);
    } finally {
      delete process.env.EBEECONTROL_RESPONSE_MODE;
    }
  });

  it('refuses protected namespaces without any API call', async () => {
    const pod = { name: 'coredns-1', namespace: 'kube-system', labels: {} };
    const fake = makeFake([pod]);
    await expect(createK8sResponseActions({ guard: guardOf(), apis: fake.apis }).isolatePod('coredns-1', 'kube-system')).rejects.toThrow(/protected/);
    expect(fake.calls).toEqual({ read: 0, patch: 0, create: 0, readPolicy: 0 });
    expect(fake.policies.size).toBe(0);
  });

  it('refuses when the namespace is unknown instead of using "default"', async () => {
    const fake = makeFake([{ name: 'web-1', namespace: 'default', labels: {} }]);
    await expect(createK8sResponseActions({ guard: guardOf(), apis: fake.apis }).isolatePod('web-1', '')).rejects.toBeInstanceOf(ResponseSkippedError);
    expect(fake.policies.size).toBe(0);
  });

  it('skips, not fails, when the pod no longer exists', async () => {
    const fake = makeFake([]);
    const err = await createK8sResponseActions({ guard: guardOf(), apis: fake.apis }).isolatePod('gone-1', 'shop').catch((e) => e);
    expect(err).toBeInstanceOf(ResponseSkippedError);
    expect(err.reason).toMatch(/no longer exists/);
    expect(fake.calls.create).toBe(0);
  });

  it('skips a pod that is already terminating', async () => {
    deploymentPod.deletionTimestamp = new Date();
    const fake = makeFake([deploymentPod]);
    await expect(createK8sResponseActions({ guard: guardOf(), apis: fake.apis }).isolatePod(deploymentPod.name, 'shop')).rejects.toThrow(/terminating/);
    expect(fake.calls.patch).toBe(0);
  });

  it('is idempotent: a policy that already exists for this pod counts as done', async () => {
    const fake = makeFake([deploymentPod]);
    const actions = createK8sResponseActions({ guard: guardOf(), apis: fake.apis });
    await actions.isolatePod(deploymentPod.name, 'shop');
    await expect(actions.isolatePod(deploymentPod.name, 'shop')).resolves.toBeUndefined();
    expect(fake.policies.size).toBe(1);
  });

  it('does not accept someone else\'s NetworkPolicy of the same name as an isolation', async () => {
    const fake = makeFake([deploymentPod]);
    const id = isolationId('shop', deploymentPod.name);
    fake.policies.set(`shop/ebeecontrol-isolate-${id}`, { metadata: { name: 'x', labels: {}, annotations: {} } });
    await expect(createK8sResponseActions({ guard: guardOf(), apis: fake.apis }).isolatePod(deploymentPod.name, 'shop')).rejects.toThrow(/not created for pod/);
  });

  it('fails, and does not count the action, when the label is not on the pod afterwards', async () => {
    const fake = makeFake([deploymentPod], { patchIgnored: true });
    const guard = guardOf({ cooldownMs: 60_000 });
    const actions = createK8sResponseActions({ guard, apis: fake.apis });
    await expect(actions.isolatePod(deploymentPod.name, 'shop')).rejects.toThrow(/not verified/);
    // A failed action must not start the cooldown.
    expect(() => guard.check('shop', deploymentPod.name)).not.toThrow();
  });

  it('propagates API errors instead of swallowing them', async () => {
    const fake = makeFake([deploymentPod], { createError: apiError(403, 'Forbidden') });
    await expect(createK8sResponseActions({ guard: guardOf(), apis: fake.apis }).isolatePod(deploymentPod.name, 'shop')).rejects.toThrow(/403/);
  });

  it('handles a 253 character pod name (label values are limited to 63)', async () => {
    const long = `a${'b'.repeat(250)}c`;
    const pod = { name: long, namespace: 'shop', labels: {} };
    const fake = makeFake([pod]);
    await createK8sResponseActions({ guard: guardOf(), apis: fake.apis }).isolatePod(long, 'shop');
    const policy = [...fake.policies.values()][0];
    for (const v of Object.values(policy.metadata.labels) as string[]) expect(v.length).toBeLessThanOrEqual(63);
    expect(policy.metadata.name.length).toBeLessThanOrEqual(253);
  });

  it('gives different pods with a common name prefix different policies', async () => {
    const a = { name: 'worker-aaaaaaaaaaaaaaaaaaaa-1', namespace: 'shop', labels: {} };
    const b = { name: 'worker-aaaaaaaaaaaaaaaaaaaa-2', namespace: 'shop', labels: {} };
    const fake = makeFake([a, b]);
    const actions = createK8sResponseActions({ guard: guardOf(), apis: fake.apis });
    await actions.isolatePod(a.name, 'shop');
    await actions.isolatePod(b.name, 'shop');
    expect(fake.policies.size).toBe(2); // the old 20 character truncation made the second look "already isolated"
  });

  it('runs a full response (isolate, then block) on one pod, but not the same step twice', async () => {
    const fake = makeFake([deploymentPod]);
    const guard = guardOf({ cooldownMs: 60_000 });
    const actions = createK8sResponseActions({ guard, apis: fake.apis });
    await actions.isolatePod(deploymentPod.name, 'shop');
    await expect(actions.blockIp(deploymentPod.name, 'shop')).resolves.toBeUndefined(); // next step of the same response
    expect(fake.policies.size).toBe(2);
    await expect(actions.isolatePod(deploymentPod.name, 'shop')).rejects.toThrow(/cooldown/);
    await expect(actions.blockIp(deploymentPod.name, 'shop')).rejects.toThrow(/cooldown/);
  });
});
