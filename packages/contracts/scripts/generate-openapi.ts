import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { stringify } from 'yaml';
import { buildOpenApiDocument } from '../src/openapi';

const doc = buildOpenApiDocument({
  baseUrl: process.env.APP_BASE_URL ?? 'https://gateway.example',
  brandName: process.env.APP_BRAND_NAME ?? 'PayOrch',
});

const outPath = resolve(__dirname, '../../../docs/openapi.yaml');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, stringify(doc), 'utf8');
console.log(`Wrote OpenAPI 3.1 spec to ${outPath}`);
