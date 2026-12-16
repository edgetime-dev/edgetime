import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Router } from '@edgetime/router';
import { generateOpenApi } from '../src/index.ts';

const info = { title: 'Orders', version: '1' };
const unused = () => {
  throw new Error('Handler executed during generation');
};

test('documents mounted and extended routes and serves a standalone snapshot', async () => {
  const app = new Router()
    .extend((r) => r.get('/', unused))
    .mount('/v1', new Router().get('/café/:id/', unused).post('/café/:id', unused));
  const document = generateOpenApi(app.routes(), { ...info, description: 'Orders API' });
  const item = document.paths['/v1/caf%C3%A9/{id}']!;
  assert.deepEqual(Object.keys(item), ['get', 'post']);
  assert.deepEqual(item.get?.parameters, [
    { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
  ]);
  assert.deepEqual(document.paths['/'], {
    get: { responses: { default: { description: 'Response' } } },
  });
  item.post!.responses = { '201': { description: 'Created' } };
  app.get('/openapi.json', () => Response.json(document));
  const response = await app.fetch(new Request('https://example.test/openapi.json'));
  assert.deepEqual(await response.json(), document);
  assert.equal(document.openapi, '3.1.1');
  assert.equal(document.info.description, 'Orders API');
  assert.equal(document.paths['/openapi.json'], undefined);
});

test('rejects unrepresentable routes and invalid info during generation', () => {
  const route = (path: string, method = 'GET') => ({ path, method });
  for (const routes of [
    [route('/x', '*')],
    [route('/', 'PURGE')],
    [route('/files/*')],
    [route('/a/{id}')],
    [route('relative')],
    [route('/:')],
    [route('/:id/:id')],
    [route('/:name'), route('/:id', 'POST')],
    [route('/'), route('/')],
  ])
    assert.throws(() => generateOpenApi(routes, info), TypeError);
  for (const invalid of [
    { ...info, version: '' },
    { ...info, title: ' ' },
    { ...info, description: 1 as never },
  ]) {
    assert.throws(() => generateOpenApi([], invalid), TypeError);
  }
  assert.throws(() => generateOpenApi([route('/'.repeat(8193))], info), RangeError);
  const many = Array.from({ length: 10_001 }, (_, i) => route(`/${i}`));
  assert.throws(() => generateOpenApi(many, info), RangeError);
  assert.deepEqual(generateOpenApi([], info), { openapi: '3.1.1', info, paths: {} });
});
