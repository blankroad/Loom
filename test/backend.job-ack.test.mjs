import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { openStore } from '../scripts/loom-job-store.mjs';
import { ROOT } from './backend-support.mjs';

test('an incomplete publication cannot acknowledge a job that never reached Herdr', context => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-ack-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  const id = store.newId();
  store.writeJob({ id, status: 'completed', pane: '1', exitCode: 0 });
  const intent = join(dir, id + '.send');
  const receipt = join(dir, id + '.ack');
  const acknowledge = () => spawnSync(process.execPath, [join(ROOT, 'scripts/loom-job.mjs'), 'ack', id], {
    encoding: 'utf8',
    env: { ...process.env, LOOM_JOBS_DIR: dir },
  });

  const release = store.acquireDispatch();
  assert.equal(typeof release, 'function');
  try {
    writeFileSync(intent, '');
    const whilePublishing = acknowledge();
    assert.equal(whilePublishing.status, 3);
    assert.match(whilePublishing.stderr, /dispatcher is still active/);
    assert.equal(existsSync(receipt), false);
  } finally {
    release();
  }

  const incomplete = acknowledge();
  assert.equal(incomplete.status, 3);
  assert.match(incomplete.stderr, /incomplete send record/);
  store.releaseSend(id);
  const rejected = acknowledge();
  assert.equal(rejected.status, 3);
  assert.match(rejected.stderr, /delivery: pending/);
  assert.equal(existsSync(receipt), false);
});
