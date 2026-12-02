// The SUB/WAVE conformance kit (@subwave/source-sdk), run as a station
// operator would, against the fake Jamendo.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENT_ID, startFakeJamendo } from './fake-jamendo.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'node_modules', '@subwave', 'source-sdk', 'dist', 'cli.js');

function conformance(config) {
  const args = [cli, 'conformance', root, '--json', ...Object.entries(config).flatMap(([k, v]) => ['--config', `${k}=${v}`])];
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd: root }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }));
  });
}

test('passes the conformance kit with no failures', async () => {
  const fake = await startFakeJamendo();
  try {
    const { code, stdout, stderr } = await conformance({ clientId: CLIENT_ID, apiUrl: fake.api });
    const report = JSON.parse(stdout || '{}');
    const failed = (report.checks ?? []).filter((c) => c.outcome === 'fail');
    assert.equal(failed.length, 0, failed.map((c) => `${c.name}: ${c.detail}`).join('\n') || stderr);
    assert.equal(code, 0);
    const warned = report.checks.filter((c) => c.outcome === 'warn');
    assert.deepEqual(warned.map((c) => c.name), [], 'no warnings');
    assert.equal(report.checks.find((c) => c.name.startsWith('stream honours Range')).outcome, 'pass');
  } finally {
    await fake.close();
  }
});

test('a wrong client id fails the health check', async () => {
  const fake = await startFakeJamendo();
  try {
    const { code, stdout } = await conformance({ clientId: 'wrong', apiUrl: fake.api });
    const report = JSON.parse(stdout);
    assert.equal(code, 1);
    assert.equal(report.checks.find((c) => c.name.startsWith('health')).outcome, 'fail');
  } finally {
    await fake.close();
  }
});
