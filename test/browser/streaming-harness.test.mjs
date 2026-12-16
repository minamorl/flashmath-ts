import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {replayStreaming} from '../fixtures/streaming/replay.mjs';

const adapterPath = fileURLToPath(new URL('../fixtures/streaming/calibration.mjs', import.meta.url));

async function calibrate(t, replace, screenshotSteps = []) {
  assert.ok(process.env.TMPDIR, 'TMPDIR required');
  const temp = await mkdtemp(join(process.env.TMPDIR, 'flashmath-streaming-'));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const outputDir = join(temp, 'replay');
  const trace = await replayStreaming({adapterPath, options: {replace}, chunks: ['x', '', '+y'], screenshotSteps, outputDir});
  assert.deepEqual(trace.consoleMessages, []);
  assert.deepEqual(trace.updates.map(update => update.prefix), ['x', 'x', 'x+y']);
  assert.deepEqual(trace.updates.map(update => update.profiler.phase), ['mount', 'update', 'update']);
  for (const {profiler} of trace.updates) {
    assert.ok(Number.isFinite(profiler.actualDurationMs) && profiler.actualDurationMs >= 0);
    assert.ok(Number.isFinite(profiler.baseDurationMs) && profiler.baseDurationMs >= 0);
    assert.ok(Number.isFinite(profiler.startTimeMs) && profiler.commitTimeMs >= profiler.startTimeMs);
  }
  const [first, ...later] = trace.updates;
  assert.deepEqual(first.nodes, {previous: 0, current: 5, retained: 0, replaced: 0, removed: 0, added: 5});
  assert.deepEqual(first.geometry, []);
  assert.ok(trace.updates.every(update => update.mathCount === 1));
  return {trace, later, outputDir};
}

test('streaming harness measures all replacements, layout deltas, merror, and selected screenshot', {timeout: 30000}, async t => {
  const {trace, later, outputDir} = await calibrate(t, true, [2]);
  for (const update of later) {
    assert.deepEqual(update.nodes, {previous: 5, current: 5, retained: 0, replaced: 5, removed: 0, added: 0});
    assert.deepEqual(update.geometry.map(element => element.match), Array(4).fill('replaced'));
    assert.deepEqual(update.geometry[0].delta, {x: 20, y: 0, width: 4, height: 6});
  }
  assert.deepEqual(trace.updates.map(update => update.merrorCount), [0, 1, 0]);
  assert.deepEqual(trace.updates.map(update => update.screenshot), [undefined, 'step-0002.png', undefined]);
  assert.deepEqual((await readdir(outputDir)).sort(), ['step-0002.png', 'trace.json']);
  assert.deepEqual(JSON.parse(await readFile(join(outputDir, 'trace.json'), 'utf8')), trace);
  const png = await readFile(join(outputDir, 'step-0002.png'));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

test('streaming harness measures retention when the adapter returns the same React element', {timeout: 30000}, async t => {
  const {later} = await calibrate(t, false);
  for (const update of later) {
    assert.deepEqual(update.nodes, {previous: 5, current: 5, retained: 5, replaced: 0, removed: 0, added: 0});
    assert.deepEqual(update.geometry.map(element => element.match), Array(4).fill('retained'));
    for (const {before, after, delta} of update.geometry) {
      assert.deepEqual(after, before);
      assert.deepEqual(delta, {x: 0, y: 0, width: 0, height: 0});
    }
  }
});
