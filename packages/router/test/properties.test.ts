import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostOf, normalizePath, pathOf, Router } from '../src/index.ts';

/** A small seeded generator, so a failing case can be reproduced from the seed in the message. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  '%',
  '%2',
  '%2f',
  '%2F',
  '%61',
  '%7e',
  '%zz',
  '%25',
  '/',
  '.',
  '..',
  'a',
  'Z',
  '0',
  '~',
  '-',
  '_',
  'é',
  ' ',
  '\\',
  '?',
  '#',
  '@',
  ':',
  '[',
  ']',
  '%C3%A9',
  '%00',
];

function text(next: () => number, max: number): string {
  let out = '';
  const length = Math.floor(next() * max);
  for (let i = 0; i < length; i++) out += PIECES[Math.floor(next() * PIECES.length)];
  return out;
}

const RUNS = 3000;

test('normalizePath is stable and leaves only well-formed upper-case escapes', () => {
  const next = random(1);
  for (let run = 0; run < RUNS; run++) {
    const path = `/${text(next, 12)}`;
    const once = normalizePath(path);
    assert.equal(normalizePath(once), once, `stable for ${JSON.stringify(path)}`);
    for (const match of once.matchAll(/%(.{0,2})/g)) {
      assert.match(match[1]!, /^[0-9A-F]{2}$/, `escape in ${JSON.stringify(once)}`);
    }
    // Decoding never changes meaning: both spellings decode to the same text.
    const decode = (value: string) => {
      try {
        return decodeURIComponent(value);
      } catch {
        return undefined;
      }
    };
    const before = decode(path.replace(/%(?![0-9A-Fa-f]{2})/g, '%25'));
    if (before !== undefined) assert.equal(decode(once), before, JSON.stringify(path));
  }
});

test('pathOf and hostOf agree with the URL parser on runtime-normalised URLs', () => {
  const next = random(2);
  const hosts = ['example.test', 'a.b.example.test', '127.0.0.1', '[::1]', 'xn--caf-dma.test'];
  for (let run = 0; run < RUNS; run++) {
    const host = hosts[Math.floor(next() * hosts.length)]!;
    const port = next() < 0.3 ? `:${Math.floor(next() * 65535)}` : '';
    const user = next() < 0.2 ? 'u:p@' : '';
    let url: URL;
    try {
      url = new URL(`https://${user}${host}${port}/${text(next, 10)}`);
    } catch {
      continue;
    }
    assert.equal(pathOf(url.href), url.pathname, url.href);
    assert.equal(hostOf(url.href), url.hostname, url.href);
  }
});

test('a path is refused exactly when it has a dot segment once normalised', async () => {
  const next = random(3);
  const app = new Router({ strictParams: false }).all('/*', (c) => c.text('ok'));
  for (let run = 0; run < RUNS; run++) {
    const path = `/${text(next, 10)}`.replace(/[?#]/g, '');
    const response = await app.fetch({
      url: `http://x${path}`,
      method: 'GET',
      headers: new Headers(),
    } as Request);
    const dotted = normalizePath(path)
      .split('/')
      .some((segment) => segment === '.' || segment === '..');
    assert.equal(response.status, dotted ? 404 : 200, JSON.stringify(path));
  }
});
