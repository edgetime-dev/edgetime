type Method = 'get' | 'put' | 'post' | 'delete' | 'options' | 'head' | 'patch' | 'trace';
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Schema = boolean | { [keyword: string]: Json };
type Content = Record<string, { schema: Schema }>;

export interface OpenApiOperation {
  summary?: string;
  description?: string;
  operationId?: string;
  tags?: string[];
  parameters?: {
    name: string;
    in: 'path' | 'query' | 'header' | 'cookie';
    required: boolean;
    schema: Schema;
  }[];
  requestBody?: { required?: boolean; content: Content };
  responses: Record<string, { description: string; content?: Content }>;
}

export interface OpenApiInfo {
  title: string;
  version: string;
  description?: string;
}

export interface OpenApiDocument {
  openapi: '3.1.1';
  info: OpenApiInfo;
  paths: Record<string, Partial<Record<Method, OpenApiOperation>>>;
  components?: { schemas: Record<string, Schema> };
}

function supported(method: string): method is Method {
  return /^(get|put|post|delete|options|head|patch|trace)$/.test(method);
}

/** Generates a standalone document from normalized router registrations, without running handlers. */
export function generateOpenApi(
  routes: Iterable<{ method: string; path: string }>,
  info: OpenApiInfo,
): OpenApiDocument {
  for (const field of ['title', 'version'] as const) {
    if (typeof info[field] !== 'string' || !info[field].trim()) {
      throw new TypeError(`OpenAPI info.${field} must be a non-empty string`);
    }
  }
  if (info.description !== undefined && typeof info.description !== 'string') {
    throw new TypeError('OpenAPI info.description must be a string');
  }

  const paths: OpenApiDocument['paths'] = {};
  const templates = new Map<string, string>();
  let count = 0;
  for (const route of routes) {
    if (++count > 10_000 || route.path.length > 8192)
      throw new RangeError('OpenAPI route limit exceeded');
    const method = route.method.toLowerCase();
    if (!supported(method)) throw new TypeError(`Unsupported OpenAPI method: ${route.method}`);
    if (!route.path.startsWith('/') || /[{}?#\\]/.test(route.path)) {
      throw new TypeError(`Invalid OpenAPI route path: ${route.path}`);
    }
    const parameters: NonNullable<OpenApiOperation['parameters']> = [];
    const names = new Set<string>();
    const path = route.path
      .split('/')
      .map((segment) => {
        if (segment === '*')
          throw new TypeError(`OpenAPI cannot represent a wildcard: ${route.path}`);
        if (!segment.startsWith(':')) return segment;
        const name = segment.slice(1);
        if (!name || names.has(name))
          throw new TypeError(`Invalid path parameter in ${route.path}`);
        names.add(name);
        parameters.push({ name, in: 'path', required: true, schema: { type: 'string' } });
        return `{${name}}`;
      })
      .join('/');
    const shape = path.replace(/\{[^}]+\}/g, '{}');
    const existing = templates.get(shape);
    if (existing !== undefined && existing !== path) {
      throw new TypeError(`Conflicting OpenAPI templates: ${existing} and ${path}`);
    }
    templates.set(shape, path);
    paths[path] ??= {};
    const item = paths[path];
    if (item[method]) throw new TypeError(`Duplicate OpenAPI operation: ${route.method} ${path}`);
    const operation: OpenApiOperation = { responses: { default: { description: 'Response' } } };
    if (parameters.length) operation.parameters = parameters;
    item[method] = operation;
  }
  const { title, version, description } = info;
  return {
    openapi: '3.1.1',
    info: description === undefined ? { title, version } : { title, version, description },
    paths,
  };
}
