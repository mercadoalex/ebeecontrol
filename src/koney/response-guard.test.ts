import { describe, it, expect } from 'vitest';
import {
  ResponseGuard,
  ResponseSkippedError,
  isValidNamespace,
  isValidPodName,
  parseResponseMode,
} from './response-guard';

function refusal(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ResponseSkippedError);
    return (e as ResponseSkippedError).reason;
  }
  throw new Error('expected the guard to refuse');
}

describe('parseResponseMode', () => {
  it('defaults to dry-run', () => {
    expect(parseResponseMode(undefined)).toBe('dry-run');
    expect(parseResponseMode('')).toBe('dry-run');
    expect(parseResponseMode('  DRY-RUN ')).toBe('dry-run');
  });
  it('accepts enforce only when spelled out', () => {
    expect(parseResponseMode('enforce')).toBe('enforce');
    expect(parseResponseMode('ENFORCE')).toBe('enforce');
  });
  it('rejects anything else instead of guessing', () => {
    for (const v of ['true', '1', 'on', 'enforcing', 'yes']) {
      expect(() => parseResponseMode(v)).toThrow(/dry-run.*enforce/);
    }
  });
});

describe('name validation', () => {
  it('accepts valid Kubernetes names', () => {
    expect(isValidNamespace('payments')).toBe(true);
    expect(isValidNamespace('a-b-1')).toBe(true);
    expect(isValidPodName('web-5d4f7c8b9-x2x4q')).toBe(true);
    expect(isValidPodName('db-0')).toBe(true);
    expect(isValidPodName('a.b.c')).toBe(true);
  });
  it('rejects names that could escape a label, path or selector', () => {
    for (const ns of ['', 'UPPER', 'a/b', 'a b', '-x', 'x-', 'a'.repeat(64), 'ns;rm', '../x']) {
      expect(isValidNamespace(ns)).toBe(false);
    }
    for (const pod of ['', 'UP', 'a/b', 'a b', '-x', 'x.', 'a'.repeat(254), '../x', 'x\n', 'x?y=1']) {
      expect(isValidPodName(pod)).toBe(false);
    }
  });
});

describe('ResponseGuard', () => {
  it('is dry-run by default and refuses with the would-be action', () => {
    const guard = new ResponseGuard();
    expect(guard.mode).toBe('dry-run');
    expect(refusal(() => guard.check('payments', 'web-1'))).toMatch(/dry-run: would isolate pod payments\/web-1/);
  });

  it('refuses an unknown namespace instead of assuming "default"', () => {
    const guard = new ResponseGuard({ mode: 'enforce' });
    expect(refusal(() => guard.check('', 'web-1'))).toMatch(/namespace is unknown/);
  });

  it('refuses invalid names', () => {
    const guard = new ResponseGuard({ mode: 'enforce' });
    expect(refusal(() => guard.check('ns', 'Bad Pod'))).toMatch(/not a valid Kubernetes name/);
    expect(refusal(() => guard.check('NS', 'pod'))).toMatch(/not a valid Kubernetes name/);
  });

  it('never isolates built-in or configured protected namespaces, in either mode', () => {
    for (const mode of ['dry-run', 'enforce'] as const) {
      const guard = new ResponseGuard({ mode, protectedNamespaces: ['ebeecontrol', 'payments'] });
      for (const ns of ['kube-system', 'kube-public', 'kube-node-lease', 'ebeecontrol', 'payments']) {
        expect(refusal(() => guard.check(ns, 'pod-1'))).toMatch(/protected/);
      }
    }
  });

  it('allows an unprotected pod in enforce mode', () => {
    const guard = new ResponseGuard({ mode: 'enforce' });
    expect(() => guard.check('shop', 'web-1')).not.toThrow();
  });

  it('applies a cooldown per pod after a recorded action', () => {
    let now = 1_000_000;
    const guard = new ResponseGuard({ mode: 'enforce', cooldownMs: 60_000, now: () => now });
    guard.check('shop', 'web-1');
    guard.record('shop', 'web-1');
    now += 30_000;
    expect(refusal(() => guard.check('shop', 'web-1'))).toMatch(/cooldown/);
    expect(() => guard.check('shop', 'web-2')).not.toThrow(); // another pod is unaffected
    now += 31_000;
    expect(() => guard.check('shop', 'web-1')).not.toThrow();
  });

  it('keeps separate cooldowns for isolate and block on the same pod', () => {
    const guard = new ResponseGuard({ mode: 'enforce', cooldownMs: 60_000 });
    guard.check('shop', 'web-1', 'isolate');
    guard.record('shop', 'web-1', 'isolate');
    expect(() => guard.check('shop', 'web-1', 'block')).not.toThrow();
    expect(refusal(() => guard.check('shop', 'web-1', 'isolate'))).toMatch(/cooldown: isolate/);
  });

  it('caps actions per hour across pods, then recovers', () => {
    let now = 1_000_000;
    const guard = new ResponseGuard({ mode: 'enforce', cooldownMs: 0, maxPerHour: 2, now: () => now });
    for (const pod of ['a', 'b']) {
      guard.check('shop', pod);
      guard.record('shop', pod);
    }
    expect(refusal(() => guard.check('shop', 'c'))).toMatch(/rate limit/);
    now += 61 * 60 * 1000;
    expect(() => guard.check('shop', 'c')).not.toThrow();
  });

  it('does not start a cooldown for an action that was only checked', () => {
    const guard = new ResponseGuard({ mode: 'enforce', cooldownMs: 60_000 });
    guard.check('shop', 'web-1');
    expect(() => guard.check('shop', 'web-1')).not.toThrow();
  });
});
