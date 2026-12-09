import { writeFileSync } from 'node:fs';
import { renderCommandReference } from '../src/commands.js';

writeFileSync(new URL('../docs/commands.md', import.meta.url), renderCommandReference());
