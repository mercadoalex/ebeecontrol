/**
 * Safety checks for response actions that change a cluster.
 *
 * Isolating a pod cuts it off from the network. A wrong or spoofed trigger would do real
 * damage, so every isolation passes through this guard, which can refuse it. A refusal is
 * not a failure and not a success: it is reported as "skipped", with the reason, and the
 * cluster is left untouched.
 *
 * Modes:
 *   dry-run  (default) decide and report; never change the cluster
 *   enforce            act, subject to the checks below
 */

/** How response actions behave. Anything other than "enforce" never changes the cluster. */
export type ResponseMode = 'dry-run' | 'enforce';

/** The kinds of action the guard rate-limits separately. */
export type GuardedAction = 'isolate' | 'block';

/** Namespaces that must never be isolated. Always applied, in addition to any configured. */
export const DEFAULT_PROTECTED_NAMESPACES = ['kube-system', 'kube-public', 'kube-node-lease'] as const;

/**
 * Thrown by a response action to say "I deliberately did not do this".
 * The executor records the action as skipped and does not retry it.
 */
export class ResponseSkippedError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'ResponseSkippedError';
  }
}

export interface GuardOptions {
  mode: ResponseMode;
  /** Added to the built-in protected namespaces. The agent's own namespace should be listed here. */
  protectedNamespaces: string[];
  /** Minimum time between two actions of the same kind on the same pod. Default 15 minutes. */
  cooldownMs: number;
  /** Maximum actions per rolling hour, across all pods and kinds. A full response is two actions. Default 10. */
  maxPerHour: number;
  /** Injectable clock for tests. */
  now: () => number;
}

export const DEFAULT_GUARD_OPTIONS: GuardOptions = {
  mode: 'dry-run',
  protectedNamespaces: [],
  cooldownMs: 15 * 60 * 1000,
  maxPerHour: 10,
  now: () => Date.now(),
};

/** Parses a mode string. Unknown values are rejected, never silently treated as enforce. */
export function parseResponseMode(value: string | undefined): ResponseMode {
  const v = (value ?? '').trim().toLowerCase();
  if (v === '' || v === 'dry-run') return 'dry-run';
  if (v === 'enforce') return 'enforce';
  throw new Error(`EBEECONTROL_RESPONSE_MODE must be "dry-run" or "enforce", got "${value}"`);
}

// Kubernetes naming rules (RFC 1123). Validating before use also keeps untrusted event
// fields out of label values, resource names and API paths.
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

export function isValidNamespace(namespace: string): boolean {
  return DNS_LABEL.test(namespace);
}

export function isValidPodName(name: string): boolean {
  return name.length <= 253 && DNS_SUBDOMAIN.test(name);
}

export class ResponseGuard {
  private readonly opts: GuardOptions;
  private readonly protectedNs: Set<string>;
  private readonly lastByPod = new Map<string, number>();
  private readonly recent: number[] = [];

  constructor(options: Partial<GuardOptions> = {}) {
    this.opts = { ...DEFAULT_GUARD_OPTIONS, ...options };
    this.protectedNs = new Set([...DEFAULT_PROTECTED_NAMESPACES, ...this.opts.protectedNamespaces]);
  }

  get mode(): ResponseMode {
    return this.opts.mode;
  }

  /**
   * Throws when the action must not happen. Returns normally when it may go ahead.
   * Call `record` after the cluster was actually changed.
   *
   * The cooldown is per pod and per action kind, so isolating a pod and then blocking its
   * ingress (two steps of one response) do not block each other.
   */
  check(namespace: string, pod: string, action: GuardedAction = 'isolate'): void {
    if (!namespace) {
      // The old code assumed "default". Acting on a guessed namespace isolates the wrong thing.
      throw new ResponseSkippedError('namespace is unknown, so the target pod cannot be identified');
    }
    if (!isValidNamespace(namespace) || !isValidPodName(pod)) {
      throw new ResponseSkippedError('namespace or pod name is not a valid Kubernetes name');
    }
    if (this.protectedNs.has(namespace)) {
      throw new ResponseSkippedError(`namespace ${namespace} is protected and is never isolated`);
    }
    if (this.opts.mode !== 'enforce') {
      throw new ResponseSkippedError(`dry-run: would isolate pod ${namespace}/${pod}`);
    }

    const now = this.opts.now();
    const last = this.lastByPod.get(`${action}:${namespace}/${pod}`);
    if (last !== undefined && now - last < this.opts.cooldownMs) {
      throw new ResponseSkippedError(`cooldown: ${action} was already applied to ${namespace}/${pod} ${Math.round((now - last) / 1000)}s ago`);
    }
    const cutoff = now - 60 * 60 * 1000;
    const inLastHour = this.recent.filter((t) => t > cutoff).length;
    if (inLastHour >= this.opts.maxPerHour) {
      throw new ResponseSkippedError(`rate limit: ${inLastHour} actions in the last hour (max ${this.opts.maxPerHour})`);
    }
  }

  /** Records that the cluster was changed for this pod. */
  record(namespace: string, pod: string, action: GuardedAction = 'isolate'): void {
    const now = this.opts.now();
    this.lastByPod.set(`${action}:${namespace}/${pod}`, now);
    this.recent.push(now);
    const cutoff = now - 60 * 60 * 1000;
    while (this.recent.length > 0 && this.recent[0] <= cutoff) this.recent.shift();
  }
}
