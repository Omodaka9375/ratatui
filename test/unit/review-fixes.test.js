// @vitest-environment happy-dom
// Regression tests from the 2026-12 full code review of RatatUI.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { knob, bind, derive, flushSync, batch } from '../../src/index.js';
import { schedule } from '../../src/scheduler.js';
import { throttle, map, formHelper } from '../../src/utils.js';
import { deepEqual } from '../../src/deep-equality.js';
import { list } from '../../src/list.js';
import { commitBoundary, CommitConflict } from '../../src/commit.js';
import { restAdapter, cfAdapter, githubAdapter } from '../../src/adapters.js';
import { slider, textInput, toggle, editable, editableImg, editableVideo, toEmbedUrl } from '../../src/controls.js';

beforeEach(() => {
  document.body.innerHTML = '';
  flushSync();
});

describe('deep-equality built-ins', () => {
  it('compares Date instances by time', () => {
    expect(deepEqual(new Date(1000), new Date(1000))).toBe(true);
    expect(deepEqual(new Date(1000), new Date(2000))).toBe(false);
  });
  it('compares RegExp by source and flags', () => {
    expect(deepEqual(/a/g, /a/g)).toBe(true);
    expect(deepEqual(/a/g, /a/i)).toBe(false);
  });
  it('compares Maps and Sets structurally', () => {
    expect(deepEqual(new Map([['a', 1]]), new Map([['a', 1]]))).toBe(true);
    expect(deepEqual(new Map([['a', 1]]), new Map([['a', 2]]))).toBe(false);
    expect(deepEqual(new Set([1, 2]), new Set([2, 1]))).toBe(true);
    expect(deepEqual(new Set([1]), new Set([1, 2]))).toBe(false);
  });
  it('rejects mismatched types', () => {
    expect(deepEqual(new Date(0), {})).toBe(false);
    expect(deepEqual(new Map(), new Set())).toBe(false);
  });
});

describe('throttle (review: trailing value was dropped forever)', () => {
  it('delivers the trailing value after each window, repeatedly', async () => {
    vi.useFakeTimers();
    const src = knob(0);
    const throttled = throttle(src, 100);
    const seen = [];
    throttled.subscribe((v) => seen.push(v));

    src.set(1); // leading edge
    await vi.advanceTimersByTimeAsync(10);
    src.set(2); // pending
    await vi.advanceTimersByTimeAsync(100); // trailing flush #1
    expect(seen).toContain(2);

    await vi.advanceTimersByTimeAsync(100); // window passes
    src.set(3); // leading edge again
    await vi.advanceTimersByTimeAsync(10);
    src.set(4); // pending again
    await vi.advanceTimersByTimeAsync(100); // trailing flush #2
    expect(seen).toContain(4); // the original bug dropped this forever
    vi.useRealTimers();
  });
});

describe('scheduler (review: claimed dedup did not exist)', () => {
  it('runs the same job once per tick even when scheduled N times', () => {
    const src = knob(1);
    let runs = 0;
    const b = { label: 'test-job', sources: [src], lastValue: undefined, lastRun: 0, runs: 0, error: null };
    const job = vi.fn(() => { runs++; });
    // N sources change in one tick -> N schedule calls for the same binding
    schedule(job, b);
    schedule(job, b);
    schedule(job, b);
    expect(job).not.toHaveBeenCalled();
    flushSync();
    expect(job).toHaveBeenCalledTimes(1);
  });
});

describe('bind (review: a thrown apply swallowed the update forever)', () => {
  it('retries the update after a failing apply', () => {
    const src = knob('a');
    let fail = true;
    const applied = [];
    bind(src, (v) => v, (v) => {
      if (fail) throw new Error('boom');
      applied.push(v);
    }, 'retry-test');
    expect(applied).toEqual([]);

    fail = false;
    src.set('b'); // first successful apply after the failure
    flushSync();
    expect(applied).toEqual(['b']);
    src.set('a');
    flushSync();
    expect(applied).toEqual(['b', 'a']);
  });
});

describe('map (review: forward writes were munged back into the source)', () => {
  it('does not write the transformed value back through reverse', () => {
    const src = knob(2);
    const mapped = map(src, (n) => n * 10, (n) => Math.floor(n / 10) + 1, 'fuzz-map');
    // transform is not an inverse of reverse — the old code fed 20 back
    // through reverse and corrupted the source.
    expect(mapped.get()).toBe(20);
    expect(src.get()).toBe(2);
    flushSync();
    expect(src.get()).toBe(2);
  });
});

describe('formHelper (review: dispose destroyed caller-owned knobs)', () => {
  it('disposes only its own subscriptions', () => {
    const name = knob('a');
    const age = knob(1);
    const form = formHelper({ name, age });
    form.dispose();
    // knobs stay usable after the form is gone
    expect(() => { name.set('b'); age.set(2); }).not.toThrow();
    expect(name.get()).toBe('b');
    expect(age.get()).toBe(2);
  });
});

describe('derive (review: failed compute returned stale value as fresh)', () => {
  it('retries after a transient transform failure', () => {
    let fail = true;
    const src = knob(1);
    const d = derive([src], (n) => {
      if (fail) throw new Error('nope');
      return n * 2;
    }, 'flaky');
    expect(d.get()).toBe(undefined); // first compute failed

    fail = false;
    src.set(2);
    expect(d.get()).toBe(4); // retried instead of returning stale forever
  });
});

describe('commit boundary (review: Object.is dirty check, in-flight races)', () => {
  const makePersist = () => {
    const p = vi.fn(async (snap) => ({ version: 'v1' }));
    return p;
  };

  it('detects structural changes as dirty (object-valued knobs)', () => {
    const items = knob([1, 2]);
    const site = commitBoundary({ items }, async () => ({ version: 'v1' }), { label: 'deep-dirty' });
    items.set([1, 2]); // structurally identical new array — old code said dirty
    flushSync();
    expect(site.dirty.get()).toBe(false);
    items.set([1, 2, 3]);
    flushSync();
    expect(site.dirty.get()).toBe(true);
  });

  it('ignores __proto__ keys from server snapshots', () => {
    const a = knob(1);
    const site = commitBoundary({ a }, async () => ({ version: 'v1' }), { label: 'proto' });
    site.conflict.set({ server: { a: 2, __proto__: { hacked: true } }, serverVersion: 'v2' });
    expect(() => site.acceptServer()).not.toThrow();
    expect(a.get()).toBe(2);
    expect(({}).hacked).toBeUndefined();
  });

  it('queues a commit issued during an in-flight save', async () => {
    let resolveSave = () => {};
    const persist = vi.fn((snap) => new Promise((res) => { resolveSave = res; }));
    const a = knob(1);
    const site = commitBoundary({ a }, persist, { label: 'chain' });

    const first = site.commit();
    a.set(2); // edit while the first save is in flight
    const second = site.commit();
    resolveSave({ version: 'v1' }); // first save settles
    await first;
    resolveSave({ version: 'v2' }); // chained save settles
    await second;
    flushSync();
    expect(persist).toHaveBeenCalledTimes(2);
    // the second save carries the latest snapshot, not the stale one
    expect(persist.mock.calls[1][0]).toEqual({ a: 2 });
  });
});

describe('rest adapter (review: weak ETags, http tokens)', () => {
  it('rejects non-localhost http:// endpoints by default', () => {
    expect(() => restAdapter('http://api.example.com')).toThrow(/cleartext/);
    expect(() => restAdapter('http://localhost:8080')).not.toThrow();
    expect(() => restAdapter('http://api.example.com', { allowInsecure: true })).not.toThrow();
  });

  it('strips weak ETag prefixes and round-trips the normalized version', async () => {
    const headers = new Map([['ETag', 'W/"abc123"']]);
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: (k) => headers.get(k) ?? null },
      json: async () => ({ data: 1 }),
    });
    const adapter = restAdapter('https://api.test/x', { fetchImpl: mockFetch });
    const { version } = await adapter.load();
    expect(version).toBe('abc123');
    await adapter.persist({ data: 2 }, { version, label: 't' });
    expect((mockFetch.mock.calls[1][1].headers)['If-Match']).toBe('abc123');
  });

  it('throws CommitConflict on 409 with the server state', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      headers: { get: () => 'server-etag' },
      json: async () => ({ server: true }),
    });
    const adapter = restAdapter('https://api.test/x', { fetchImpl: mockFetch });
    await expect(adapter.persist({ a: 1 }, { version: 'old', label: 't' })).rejects.toBeInstanceOf(CommitConflict);
  });
});

describe('cf adapter', () => {
  it('rejects non-localhost http:// endpoints by default', () => {
    expect(() => cfAdapter('http://worker.example.com')).toThrow(/cleartext/);
    expect(() => cfAdapter('http://127.0.0.1:8787')).not.toThrow();
  });

  it('surfaces 409 with snapshot and version (StatEnv publish protocol)', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'Version conflict', snapshot: { v: 1 }, version: 'uuid-1' }),
    });
    const adapter = cfAdapter('https://statenv.example.com/myapp/publish/page', { fetchImpl: mockFetch });
    let thrown;
    try {
      await adapter.persist({ v: 2 }, { version: 'uuid-0', label: 't' });
    } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(CommitConflict);
    expect(thrown.serverSnapshot).toEqual({ v: 1 });
    expect(thrown.serverVersion).toBe('uuid-1');
  });
});

describe('github adapter (review: btoa broke on non-Latin-1)', () => {
  it('round-trips emoji and CJK through base64', async () => {
    const responses = [
      { ok: true, status: 200, json: async () => ({ sha: 'sha-0', content: btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify({ title: 'Héllo 🎉 世界' })))) }) },
      { ok: true, status: 200, json: async () => ({ content: { sha: 'sha-1' } }) },
    ];
    const mockFetch = vi.fn().mockImplementation(async () => responses.shift());
    const adapter = githubAdapter({ owner: 'o', repo: 'r', path: 'c.json', token: 't', fetchImpl: mockFetch });

    const loaded = await adapter.load();
    expect(loaded.snapshot).toEqual({ title: 'Héllo 🎉 世界' });

    // persist must not throw InvalidCharacterError on non-Latin-1 content
    await expect(adapter.persist({ title: 'Héllo 🎉 世界' }, { version: 'sha-0', label: 't' })).resolves.toEqual({ version: 'sha-1' });
  });

  it('treats a 422 sha-mismatch as a conflict but other 422s as errors', async () => {
    const shaMismatch = {
      ok: false, status: 422,
      json: async () => ({ message: 'contents.sha was not "old" — does not match' }),
    };
    const badRequest = {
      ok: false, status: 422,
      json: async () => ({ message: 'Invalid request: bad branch name' }),
    };
    const adapter = githubAdapter({ owner: 'o', repo: 'r', path: 'c.json', token: 't', fetchImpl: (async () => shaMismatch) });
    await expect(adapter.persist({ a: 1 }, { version: 'old', label: 't' })).rejects.toBeInstanceOf(CommitConflict);

    const adapter2 = githubAdapter({ owner: 'o', repo: 'r', path: 'c.json', token: 't', fetchImpl: (async () => badRequest) });
    await expect(adapter2.persist({ a: 1 }, { version: 'old', label: 't' })).rejects.toThrow(/bad branch/);
  });
});

describe('toEmbedUrl (review: unknown schemes passed into iframe.src)', () => {
  const viaVideo = (url) => {
    // exercised through the exported surface via a throwaway element
    const el = document.createElement('iframe');
    const src = toEmbedUrl(url);
    el.src = src;
    return src;
  };

  it('converts YouTube and Vimeo watch URLs', () => {
    expect(viaVideo('https://youtube.com/watch?v=dQw4w9WgXcQ')).toBe('https://www.youtube.com/embed/dQw4w9WgXcQ');
    expect(viaVideo('https://vimeo.com/12345')).toBe('https://player.vimeo.com/video/12345');
  });

  it('rejects javascript: in every disguise', () => {
    expect(viaVideo('javascript:alert(1)')).toBe('');
    expect(viaVideo('jav\tascript:alert(1)')).toBe('');
    expect(viaVideo('\u0001javascript:alert(1)')).toBe('');
    expect(viaVideo('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(viaVideo('ipfs://QmXy')).toBe('');
  });

  it('allows https embeds and direct videos', () => {
    expect(viaVideo('https://example.com/video.mp4')).toBe('https://example.com/video.mp4');
  });
});

describe('list (review: index keys mutated the wrong row)', () => {
  it('reuses rows by id and does not shift them on delete', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const src = knob([
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
      { id: 'c', name: 'C' },
    ]);
    const knobs = {};
    let created = 0;
    list(container, src, (item) => {
      const id = item.get().id;
      knobs[id] = item;
      created++;
      const row = document.createElement('div');
      row.textContent = item.get().name;
      return row;
    });
    flushSync();
    expect(created).toBe(3);

    // Delete 'a': rows b and c keep their own knobs and identity
    src.set([{ id: 'b', name: 'B' }, { id: 'c', name: 'C' }]);
    flushSync();
    expect(created).toBe(3); // no row churn
    expect(knobs.b.get()).toEqual({ id: 'b', name: 'B' });
    expect(knobs.c.get()).toEqual({ id: 'c', name: 'C' });
    expect(container.children.length).toBe(2);
  });
});

describe('batch (existing behaviour kept green after scheduler rewrite)', () => {
  it('flushes all updates inside the batch synchronously', () => {
    const a = knob(1);
    const b = knob(2);
    let calls = 0;
    batch(() => { a.set(10); b.set(20); calls++; });
    expect(a.get()).toBe(10);
    expect(b.get()).toBe(20);
    expect(calls).toBe(1);
  });
});
