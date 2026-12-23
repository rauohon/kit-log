import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toApiSchema, claudeClient } from './claude.js';
import { CLASSIFY, PARTS, DECAL_ITEMS, LABEL_NUMBER, partLocate } from './prompts.js';

// every object closed, no constraint the structured-output API rejects
function walk(s, fn) {
  if (Array.isArray(s)) return s.forEach((x) => walk(x, fn));
  if (!s || typeof s !== 'object') return;
  fn(s);
  for (const v of Object.values(s)) walk(v, fn);
}

test('toApiSchema: Ollama schemas become API structured-output schemas', () => {
  for (const sch of [CLASSIFY.schema, PARTS.schema, DECAL_ITEMS.schema, LABEL_NUMBER.schema, partLocate(['A1', 'D1-2']).schema]) {
    const out = toApiSchema(sch);
    walk(out, (o) => {
      if (o.type === 'object') assert.equal(o.additionalProperties, false);
      for (const k of ['minItems', 'maxItems', 'minimum', 'maximum']) assert.ok(!(k in o), `${k} left in schema`);
      assert.ok(!Array.isArray(o.type), 'type arrays become anyOf');
    });
  }
  // enum and required survive
  const loc = toApiSchema(partLocate(['A1', 'D1-2']).schema);
  assert.deepEqual(loc.properties.labels.items.properties.label.enum, ['A1', 'D1-2']);
  assert.deepEqual(loc.required, ['labels']);
  assert.deepEqual(toApiSchema(LABEL_NUMBER.schema).properties.number, { anyOf: [{ type: 'string' }, { type: 'null' }] });
  // the source schema is not modified (prompts.js stays the Ollama version)
  assert.equal(PARTS.schema.additionalProperties, undefined);
});

test('claudeClient.status without a key says so (no request)', async () => {
  const st = await claudeClient({ apiKey: '' }).status();
  assert.equal(st.ok, false);
  assert.match(st.msg, /API 키/);
});
