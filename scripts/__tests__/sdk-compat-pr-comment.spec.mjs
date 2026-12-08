import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../sdk-compat-pr-comment.mjs', import.meta.url));

// A diagnostics root with one language that has a report, one that lacks it by
// accident, and one that lacks it on purpose (`skip_compat` in the matrix).
function makeArtifacts() {
  const root = mkdtempSync(join(tmpdir(), 'sdk-compat-comment-'));
  mkdirSync(join(root, 'diagnostics', 'oagen-diagnostics-go'), { recursive: true });
  writeFileSync(
    join(root, 'diagnostics', 'oagen-diagnostics-go', 'compat-report.json'),
    JSON.stringify({ language: 'go', summary: { breaking: 0, softRisk: 0, additive: 0 }, changes: [] }),
  );
  mkdirSync(join(root, 'diagnostics', 'oagen-diagnostics-ios'), { recursive: true });
  mkdirSync(join(root, 'diagnostics', 'oagen-diagnostics-android'), { recursive: true });
  writeFileSync(
    join(root, 'sdk-matrix.json'),
    JSON.stringify([{ language: 'android', skip_compat: true }, { language: 'go' }, { language: 'ios' }]),
  );
  return root;
}

function render(root, extraArgs) {
  const output = join(root, 'comment.md');
  const result = spawnSync(
    process.execPath,
    [SCRIPT, '--artifacts-root', join(root, 'diagnostics'), '--output', output, ...extraArgs],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return readFileSync(output, 'utf8');
}

test('a skip_compat language renders as skipped, not as missing diagnostics', () => {
  const root = makeArtifacts();
  try {
    const markdown = render(root, ['--matrix', join(root, 'sdk-matrix.json')]);
    assert.ok(markdown.includes('| android | skipped | skipped | skipped |'), markdown);
    assert.ok(markdown.includes('### Compat check skipped'), markdown);
    assert.ok(markdown.includes('- android: compat check skipped'), markdown);
    // The accidental gap still reads as missing.
    assert.ok(markdown.includes('| ios | n/a | n/a | n/a |'), markdown);
    assert.ok(markdown.includes('- ios: compat-report.json missing'), markdown);
    assert.ok(!markdown.includes('- android: compat-report.json missing'), markdown);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('without a matrix every language without a report is missing', () => {
  const root = makeArtifacts();
  try {
    const markdown = render(root, []);
    assert.ok(markdown.includes('| android | n/a | n/a | n/a |'), markdown);
    assert.ok(markdown.includes('- android: compat-report.json missing'), markdown);
    assert.ok(!markdown.includes('Compat check skipped'), markdown);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
