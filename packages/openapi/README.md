# @edgetime/openapi

Generate an OpenAPI 3.1.1 document from an edgetime router at startup. The generator reads
registered methods and normalized paths, including routes installed by extensions and mounts.
It takes no runtime dependencies.

```ts
import { generateOpenApi } from '@edgetime/openapi';
import { Router } from '@edgetime/router';

const app = new Router().get('/orders/:id', (c) => c.json({ id: c.params.id }));
const document = generateOpenApi(app.routes(), { title: 'Orders', version: '1.0' });

// The handler knows its response shape. Supply it here for client generators.
document.paths['/orders/{id}']!.get!.responses = {
  '200': {
    description: 'The requested order',
    content: {
      'application/json': {
        schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      },
    },
  },
};

const json = JSON.stringify(document);
app.get('/openapi.json', () => new Response(json, {
  headers: { 'content-type': 'application/json' },
}));
```

`generateOpenApi(routes, info)` accepts an iterable of `{ method, path }` records.
`OpenApiInfo` requires a title and API version and accepts a description. The returned
`OpenApiDocument` is a mutable snapshot. Generate it after registering the routes to publish.
To document a subset, pass only those registrations.

Each `:name` segment becomes a required string path parameter. Methods sharing a path appear
together. Each `OpenApiOperation` starts with a default response covering unspecified statuses.
You can add request bodies, response schemas, tags, summaries, and query parameters, and share
schemas through `document.components.schemas`. Generation never executes a handler. Implicit
HEAD and OPTIONS responses are omitted.

Generation throws for catch-all methods, custom methods, wildcard segments, duplicate operations,
and equivalent templates with different parameter names. Filter catch-all routes when generating
a document for an API that also serves static files. Input is limited to 10,000 registrations and
8,192 UTF-16 code units per path.
