// Writes docs/providers.md from src/guides.ts. Run with `npm run docs`.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { guidesMarkdown } from '../src/guides.ts';

writeFileSync(join(dirname(fileURLToPath(import.meta.url)), '../docs/providers.md'), guidesMarkdown());
console.info('Wrote docs/providers.md');
