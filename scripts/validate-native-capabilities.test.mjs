import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
const validator = 'scripts/validate-native-capabilities.mjs';
const evidenceMismatch = 'must match exact documented model evidence or maintainer declaration, or remain unknown';

async function fixtureDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'native-capabilities-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'scripts'));
  await copyFile(new URL(validator, root), join(dir, validator));
  return dir;
}

async function fixture(t, mutate) {
  const dir = await fixtureDir(t);
  for (const file of ['models.json', 'codex_client_models.json', 'native-capabilities-evidence.json', 'gemini-native-search-declaration.json', 'scripts/apply-gemini-search-declaration.mjs']) {
    await copyFile(new URL(file, root), join(dir, file));
  }
  if (mutate) {
    const models = JSON.parse(await readFile(join(dir, 'models.json'), 'utf8'));
    mutate(models);
    await writeFile(join(dir, 'models.json'), JSON.stringify(models));
  }
  const run = () => execFileSync(process.execPath, [join(dir, validator)], { encoding: 'utf8', stdio: 'pipe' });
  run.apply = () => execFileSync(process.execPath, [join(dir, 'scripts/apply-gemini-search-declaration.mjs')], { encoding: 'utf8', stdio: 'pipe' });
  run.readModels = async () => JSON.parse(await readFile(join(dir, 'models.json'), 'utf8'));
  return run;
}

// A bad row in the real catalog must never satisfy a rejection test.
async function rejectionFixture(t, mutate) {
  const dir = await fixtureDir(t);
  const supported = (id) => ({ id, native_capabilities: { web_search: true } });
  const models = {
    claude: [supported('claude-opus-5')],
    xai: [],
    'codex-free': [supported('gpt-5.5')],
    gemini: [supported('gemini-2.5-flash')],
  };
  const declaration = {
    kind: 'maintainer-declaration', web_search: true, protocol: 'gemini', tool: 'googleSearch',
    evidence: 'Test fixture', verification: 'Test fixture',
    models: { gemini: ['gemini-2.5-flash'] },
  };
  mutate?.(models, declaration);
  const inputs = {
    'models.json': models,
    'gemini-native-search-declaration.json': declaration,
    'codex_client_models.json': { models: [{ slug: 'gpt-5.5', supports_search_tool: true }] },
    'native-capabilities-evidence.json': {
      claude: { 'claude-opus-5': { web_search: true, source: 'https://example.invalid/fixture' } },
    },
  };
  for (const [file, data] of Object.entries(inputs)) {
    await writeFile(join(dir, file), JSON.stringify(data));
  }
  return join(dir, validator);
}

async function rejectsMutation(t, target, reason, mutate) {
  const script = await rejectionFixture(t, mutate);
  // Each fixture has a unique module URL. Inspect the validator's assertion directly.
  await assert.rejects(import(pathToFileURL(script)), (error) => {
    assert.equal(error.code, 'ERR_ASSERTION');
    assert.equal(error.message.split('\n')[0], `${target}: ${reason}`);
    return true;
  });
}

test('validates the curated catalog', async (t) => {
  const run = await fixture(t);
  const models = await run.readModels();
  const annotated = Object.values(models).flat()
    .filter((model) => model.native_capabilities?.web_search !== undefined);
  assert.equal(run().trim(), `Validated ${annotated.length} native web-search annotations.`);
});

test('rejects an unsupported claim at the end of the curated catalog', async (t) => {
  const run = await fixture(t, (models) => {
    models['test-provider'] = [{ id: 'unverified-test-model', native_capabilities: { web_search: true } }];
  });
  assert.throws(run, (error) => {
    assert.equal(error.status, 1);
    const diagnostic = error.stderr.split('\n').find((line) => line.startsWith('AssertionError'));
    assert.equal(diagnostic, `AssertionError [ERR_ASSERTION]: test-provider/unverified-test-model: ${evidenceMismatch}`);
    return true;
  });
});

test('accepts the unmodified rejection fixture', async (t) => {
  const script = await rejectionFixture(t);
  const stdout = execFileSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(stdout.trim(), 'Validated 3 native web-search annotations.');
});

test('rejects non-boolean declarations', async (t) => {
  await rejectsMutation(t, 'claude/claude-opus-5', 'web_search must be boolean', (models) => {
    models.claude[0].native_capabilities.web_search = 'true';
  });
});

test('rejects contradicting exact Codex evidence', async (t) => {
  await rejectsMutation(t, 'codex-free/gpt-5.5', 'does not match Codex client metadata', (models) => {
    models['codex-free'][0].native_capabilities.web_search = false;
  });
});

for (const value of [true, false]) {
  test(`rejects unsupported assertions for an unknown model (${value})`, async (t) => {
    await rejectsMutation(t, 'claude/unverified-test-model', evidenceMismatch, (models) => {
      models.claude.push({ id: 'unverified-test-model', native_capabilities: { web_search: value } });
    });
  });
}

test('does not borrow evidence from another provider', async (t) => {
  await rejectsMutation(t, 'xai/claude-opus-5', evidenceMismatch, (models) => {
    models.xai.push({ id: 'claude-opus-5', native_capabilities: { web_search: true } });
  });
});

test('declares all 62 existing Gemini entries including images and aliases', async () => {
  const models = JSON.parse(await readFile(new URL('models.json', root), 'utf8'));
  const declaration = JSON.parse(await readFile(new URL('gemini-native-search-declaration.json', root), 'utf8'));
  assert.equal(declaration.kind, 'maintainer-declaration');
  const expectedCounts = { gemini: 14, vertex: 16, 'gemini-cli': 7, aistudio: 16, antigravity: 9 };
  for (const [provider, count] of Object.entries(expectedCounts)) {
    assert.equal(declaration.models[provider].length, count);
    for (const id of declaration.models[provider]) {
      assert.equal(models[provider].find((model) => model.id === id)?.native_capabilities?.web_search, true);
    }
  }
});

for (const value of [undefined, false]) {
  test(`rejects missing or contradictory Gemini annotations (${value})`, async (t) => {
    await rejectsMutation(t, 'gemini/gemini-2.5-flash', evidenceMismatch, (models) => {
      const model = models.gemini[0];
      if (value === undefined) delete model.native_capabilities;
      else model.native_capabilities.web_search = value;
    });
  });
}

for (const value of [true, false]) {
  test(`does not infer capabilities for future Gemini IDs (${value})`, async (t) => {
    await rejectsMutation(t, 'gemini/gemini-unverified-future', evidenceMismatch, (models) => {
      models.gemini.push({ id: 'gemini-unverified-future', native_capabilities: { web_search: value } });
    });
  });
}

test('does not borrow Gemini declarations across providers', async (t) => {
  await rejectsMutation(t, 'claude/gemini-2.5-flash', evidenceMismatch, (models) => {
    models.claude.push({ id: 'gemini-2.5-flash', native_capabilities: { web_search: true } });
  });
});

test('rejects declarations for missing catalog models', async (t) => {
  await rejectsMutation(t, 'gemini/gemini-unverified-future', 'declaration must match exactly one catalog model', (models, declaration) => {
    declaration.models.gemini.push('gemini-unverified-future');
  });
});

test('rejects duplicate declarations', async (t) => {
  await rejectsMutation(t, 'gemini/gemini-2.5-flash', 'duplicate Gemini declarations', (models, declaration) => {
    declaration.models.gemini.push('gemini-2.5-flash');
  });
});

test('applies only exact declarations, preserves other fields, and is idempotent', async (t) => {
  const run = await fixture(t, (models) => {
    const model = models.gemini.find((entry) => entry.id === 'gemini-2.5-flash');
    model.native_capabilities = { other_capability: true };
    models.gemini.push({ id: 'gemini-unverified-future', description: 'Remain unknown' });
  });
  const before = await run.readModels();
  assert.match(run.apply(), /Applied 62 Gemini native web-search declarations/);
  const after = await run.readModels();
  before.gemini.find((model) => model.id === 'gemini-2.5-flash').native_capabilities.web_search = true;
  assert.deepEqual(after, before);
  assert.match(run(), /Validated \d+ native web-search annotations/);
  run.apply();
  assert.deepEqual(await run.readModels(), after);
});

test('leaves unverified model IDs unknown', async (t) => {
  const run = await fixture(t, (models) => {
    models.claude.push({ id: 'unverified-test-model' });
  });
  assert.match(run(), /Validated \d+ native web-search annotations/);
});
