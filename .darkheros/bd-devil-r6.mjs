import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
const require = createRequire('/home/aoyama/music-lesson-studio/src/api.js');
const api = require('/home/aoyama/music-lesson-studio/src/api.js');
const { createStore } = await import('file:///home/aoyama/music-lesson-studio/src/events/store.js');

function mkStore() {
  const dir = mkdtempSync(join(tmpdir(), 'bd-'));
  return createStore(dir); // guess signature; fallback below
}
