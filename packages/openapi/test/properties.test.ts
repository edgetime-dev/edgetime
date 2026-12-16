import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateOpenApi } from '../src/index.ts';

test('mixed literal and parameter segments preserve position and parameter order', () => {
  let seed = 42;
  for (let run = 0; run < 300; run++) {
    const segments: string[] = [];
    const names: string[] = [];
    const template: string[] = [];
    for (let i = 0; i < 8; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      if (seed < 0x80000000) {
        names.push(`p${i}`);
        segments.push(`:p${i}`);
        template.push(`{p${i}}`);
      } else {
        segments.push(`literal:${i}`);
        template.push(`literal:${i}`);
      }
    }
    const path = `/${segments.join('/')}`;
    const document = generateOpenApi([{ method: 'GET', path }], { title: 'API', version: '1' });
    const operation = document.paths[`/${template.join('/')}`]?.get;
    assert.ok(operation, path);
    assert.deepEqual(operation.parameters?.map((p) => p.name) ?? [], names);
  }
});
