// Offline HTTP branch check. Load the real handler and HTTP helpers in memory.
// The Supabase transport and unused tournament reducer are isolated doubles.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
function load(relative, dependencies = {}) {
  const source = readFileSync(resolve(root, relative), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} };
  const require = (id) => {
    if (id in dependencies) return dependencies[id];
    throw new Error(`Unexpected dependency in offline receipt check: ${id}`);
  };
  new Function('exports', 'require', 'module', code)(module.exports, require, module);
  return module.exports;
}
const http = load('supabase/functions/_shared/tournamentHttp.ts');
const { createTournamentPublicHandler } = load('supabase/functions/tournament-public/handler.ts', {
  'https://esm.sh/@supabase/supabase-js@2.106.2': { createClient: () => { throw new Error('Use the injected offline transport.'); } },
  '../_shared/tournamentHttp.ts': http,
  '../_shared/tournament/index.ts': { normalizedPublicSignupIntent: (value) => value },
});
for (const [receipt, expectedStatus, expectedCode] of [
  [{ status: 'deleted' }, 410, 'EVENT_DELETED'],
  [{ status: 'not_found' }, 404, 'NOT_FOUND'],
  [{ status: 'replayed', result: { entryId: 'entry', admission: 'confirmed' } }, 200, undefined],
]) {
  let calls = 0;
  const handler = createTournamentPublicHandler({
    env: (name) => ({ SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-only', SUPABASE_ANON_KEY: 'synthetic-only', TOURNAMENT_IDEMPOTENCY_SECRET: 'synthetic-test-only' })[name],
    createClient: () => ({ rpc: async (name) => { calls += 1; assert.equal(name, 'internal_lookup_tournament_receipt_v1'); return { data: receipt, error: null }; } }),
  });
  const response = await handler(new Request('http://127.0.0.1/functions/v1/tournament-public?slug=synthetic', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contractVersion: 2, commandId: '77000000-0000-4000-8000-000000000001', tournamentId: '77000000-0000-4000-8000-000000000002', divisionId: 'division', playerOne: 'Synthetic One', playerTwo: 'Synthetic Two', teamName: '', contact: '' }),
  }));
  const body = await response.json();
  assert.equal(response.status, expectedStatus);
  assert.equal(body.code, expectedCode);
  assert.equal(calls, 1);
  if (expectedStatus !== 200) assert.equal(body.result, undefined);
}
process.stdout.write('Offline Tournament deleted, missing and replayed receipt HTTP checks passed\n');
