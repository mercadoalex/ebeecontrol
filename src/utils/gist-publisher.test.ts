import { describe, it, expect, vi, afterEach } from 'vitest';
import { publishToGist } from './gist-publisher';

function mockFetch() {
  const fn = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({ html_url: 'https://gist.github.com/x', id: 'x' }) });
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe('publishToGist', () => {
  it('creates a secret gist by default', async () => {
    const fetchFn = mockFetch();
    await publishToGist('incident 1', 'report body', 'token');
    const body = JSON.parse(fetchFn.mock.calls[0][1].body);
    expect(body.public).toBe(false);
  });

  it('creates a public gist only when asked explicitly', async () => {
    const fetchFn = mockFetch();
    await publishToGist('demo', 'report body', 'token', { public: true });
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).public).toBe(true);
  });

  it('does not treat truthy-but-not-true values as public', async () => {
    const fetchFn = mockFetch();
    await publishToGist('demo', 'body', 'token', { public: 'yes' as unknown as boolean });
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).public).toBe(false);
  });

  it('sanitizes the file name', async () => {
    const fetchFn = mockFetch();
    await publishToGist('../../etc/passwd x', 'body', 'token');
    const files = Object.keys(JSON.parse(fetchFn.mock.calls[0][1].body).files);
    expect(files).toEqual(['------etc-passwd-x.md']);
  });

  it('throws when GitHub refuses', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    await expect(publishToGist('t', 'b', 'bad')).rejects.toThrow(/401/);
  });
});
