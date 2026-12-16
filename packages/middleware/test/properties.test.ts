import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addressKey, parseTraceparent } from '../src/index.ts';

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

const RUNS = 3000;

/** One of the ways eight groups can be written: padded, upper-case, shortened, IPv4 at the end. */
function spell(groups: number[], next: () => number): string {
  const hex = (group: number): string => {
    let text = group.toString(16);
    if (next() < 0.3) text = text.padStart(4, '0');
    return next() < 0.3 ? text.toUpperCase() : text;
  };
  const tail =
    next() < 0.2
      ? [`${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`]
      : [hex(groups[6]!), hex(groups[7]!)];
  const parts = [...groups.slice(0, 6).map(hex), ...tail];
  // Shorten one run of zero groups to "::", as a writer may.
  const zeros: [start: number, length: number][] = [];
  for (let i = 0; i < 6; i++) {
    let length = 0;
    while (i + length < 6 && groups[i + length] === 0) length++;
    if (length > 0) zeros.push([i, 1 + Math.floor(next() * length)]);
  }
  if (zeros.length === 0 || next() < 0.3) return parts.join(':');
  const [start, length] = zeros[Math.floor(next() * zeros.length)]!;
  return `${parts.slice(0, start).join(':')}::${parts.slice(start + length).join(':')}`;
}

test('addressKey gives every spelling of an address, and every address in its range, one key', () => {
  const next = random(11);
  for (let run = 0; run < RUNS; run++) {
    const groups = Array.from({ length: 8 }, () =>
      next() < 0.35 ? 0 : Math.floor(next() * 0x10000),
    );
    // Not an IPv4-mapped address, which is keyed as IPv4.
    if (groups[5] === 0xffff) groups[4] = 1;
    const bits = next() < 0.5 ? 64 : 1 + Math.floor(next() * 128);
    const key = addressKey(spell(groups, next), bits);
    assert.match(key, new RegExp(`^[0-9a-f:]+/${bits}$`), groups.join(','));
    assert.equal(addressKey(spell(groups, next), bits), key, groups.join(','));
    // Changing any bit past the prefix leaves the key alone; changing one inside it does not.
    const bit = Math.floor(next() * 128);
    const other = [...groups];
    other[bit >> 4] = other[bit >> 4]! ^ (0x8000 >> (bit & 15));
    if (other[5] === 0xffff && other.slice(0, 5).every((group) => group === 0)) continue;
    const moved = addressKey(spell(other, next), bits);
    if (bit < bits) assert.notEqual(moved, key, `bit ${bit} of ${groups.join(',')}/${bits}`);
    else assert.equal(moved, key, `bit ${bit} of ${groups.join(',')}/${bits}`);
  }
});

test('addressKey never throws on text and leaves what is not an address alone', () => {
  const next = random(12);
  const pieces = [
    ':',
    '::',
    '.',
    '0',
    '1',
    'f',
    'F',
    'g',
    'ffff',
    '255',
    '256',
    '%',
    '/',
    ' ',
    '[',
  ];
  for (let run = 0; run < RUNS; run++) {
    let text = '';
    const length = Math.floor(next() * 14);
    for (let i = 0; i < length; i++) text += pieces[Math.floor(next() * pieces.length)];
    const key = addressKey(text);
    if (key !== text) assert.match(key, /^(?:[0-9a-f:]+\/64|\d+\.\d+\.\d+\.\d+)$/, text);
    assert.equal(addressKey(key), key.includes('/') ? key : addressKey(key), text);
  }
});

test('parseTraceparent accepts exactly the well-formed headers', () => {
  const next = random(13);
  const hex = (length: number, alphabet = '0123456789abcdef'): string => {
    let out = '';
    for (let i = 0; i < length; i++) out += alphabet[Math.floor(next() * alphabet.length)];
    return out;
  };
  for (let run = 0; run < RUNS; run++) {
    const traceId = next() < 0.05 ? '0'.repeat(32) : hex(32);
    const parentId = next() < 0.05 ? '0'.repeat(16) : hex(16);
    const flags = hex(2);
    const version = next() < 0.7 ? '00' : next() < 0.2 ? 'ff' : hex(2);
    const more = next() < 0.15 ? '-extra' : '';
    const header = `${version}-${traceId}-${parentId}-${flags}${more}`;
    const valid =
      version !== 'ff' &&
      !(version === '00' && more !== '') &&
      !/^0+$/.test(traceId) &&
      !/^0+$/.test(parentId);
    const parsed = parseTraceparent(header);
    if (!valid) {
      assert.equal(parsed, undefined, header);
      continue;
    }
    assert.deepEqual(
      parsed,
      { traceId, parentId, sampled: (Number.parseInt(flags, 16) & 1) === 1 },
      header,
    );
    // Any single character that is not a lower-case hex digit or a separator spoils it.
    const at = Math.floor(next() * header.length);
    const spoiled = `${header.slice(0, at)}${'GZ_ :'[Math.floor(next() * 5)]}${header.slice(at + 1)}`;
    if (version === '00') assert.equal(parseTraceparent(spoiled), undefined, spoiled);
  }
});
