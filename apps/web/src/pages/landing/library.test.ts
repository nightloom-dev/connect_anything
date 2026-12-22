import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EXAMPLES } from '../../features/builder/examples.ts';
import { LIBRARY } from './library.ts';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../../../../fixtures/${name}`, import.meta.url), 'utf8'));

test('the library shows every ready recipe of the builder, in its order', () => {
  // the pages say "ten"
  assert.equal(LIBRARY.length, 10);
  assert.deepEqual(
    LIBRARY.map(({ name, programId, what, fixture }) => ({ name, programId, what, fixture })),
    EXAMPLES.map(({ name, program, ready }) => ({ name, programId: program, what: ready.what, fixture: ready.fixture })),
  );
});

for (const program of LIBRARY)
  test(`the figures of ${program.name} are those the simulator gave`, () => {
    const result = fixture(`${program.fixture}.result.json`);
    assert.equal(result.verdict, 'ok');
    assert.equal(program.computeUnits, result.computeUnits);
    assert.equal(program.txBytes, result.txBytes);
  });
