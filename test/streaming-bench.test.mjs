import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { cases, chunkers, chunksFor } from '../bench/streaming/cases.mjs';
import current from '../bench/streaming/current.mjs';
import { measureStream } from '../bench/streaming/meter.mjs';
import { summarizeJsonl } from '../bench/streaming/report.mjs';
import { renderChart } from '../bench/streaming/svg.mjs';

const fixture = { id: 'calibration', family: 'calibration', size: 'short' };

function tree() {
  const pair = [createElement('mi', null, 'x'), createElement('merror', null, 'bad')];
  return createElement('math', null, [pair, pair, null, false, 7]);
}

function counts({ newElements, reusedElements, childArrays, newChildArrays, reusedChildArrays }) {
  return [newElements, reusedElements, childArrays, newChildArrays, reusedChildArrays];
}

test('meter counts element and child-array identity separately from output occurrences', () => {
  const fresh = { id: 'fresh', create: () => ({ update: () => ({ element: tree() }) }) };
  const rebuilt = [...measureStream(fresh, fixture, ['a', 'bc'])];
  assert.deepEqual(rebuilt.map(counts), [[3, 0, 2, 2, 0], [3, 0, 2, 2, 0]]);
  assert.deepEqual(rebuilt.map(row => row.newChildArraySlots), [7, 7]);
  assert.deepEqual(rebuilt.map(row => [row.elementNodes, row.outputNodes, row.merrors]), [[5, 10, 2], [5, 10, 2]]);
  assert.deepEqual(rebuilt.map(row => [row.step, row.inputLength, row.chunkLength]), [[1, 1, 1], [2, 3, 2]]);
  assert.ok(rebuilt.every(row => row.stagesUs === null && row.cpuUserUs >= 0 && row.cpuSystemUs >= 0));

  const cached = {
    id: 'cached',
    create() {
      const root = tree();
      const stagesUs = { scan: 0, parse: 2, mathml: 3, react: 4 };
      return {
        update(chunk) {
          stagesUs.scan += chunk.length;
          const element = chunk === 'd' ? createElement('math', null, root.props.children) : root;
          return { element, stagesUs };
        },
      };
    },
  };
  const reused = [...measureStream(cached, fixture, ['a', 'bc', 'd'])];
  assert.deepEqual(reused.map(counts), [[3, 0, 2, 2, 0], [0, 3, 2, 0, 2], [1, 2, 2, 0, 2]]);
  assert.deepEqual(reused.map(row => row.newChildArraySlots), [7, 0, 0]);
  assert.deepEqual(reused.map(row => row.stagesUs), [
    { scan: 1, parse: 2, mathml: 3, react: 4 },
    { scan: 3, parse: 2, mathml: 3, react: 4 },
    { scan: 4, parse: 2, mathml: 3, react: 4 },
  ]);
  assert.deepEqual(counts(measureStream(cached, fixture, ['a']).next().value), [3, 0, 2, 2, 0]);
});

test('rebuilding a flat sibling array counts every slot even with element reuse', () => {
  const flat = {
    id: 'flat',
    create() {
      const siblings = [];
      return {
        update(chunk) {
          siblings.push(createElement('mi', { key: siblings.length }, chunk));
          return { element: createElement('math', null, siblings.slice()) };
        },
      };
    },
  };
  const rows = [...measureStream(flat, fixture, ['a', 'b', 'c', 'd'])];
  assert.deepEqual(rows.map(row => row.reusedElements), [0, 1, 2, 3]);
  assert.deepEqual(rows.map(row => row.newChildArrays), [1, 1, 1, 1]);
  assert.deepEqual(rows.map(row => row.newChildArraySlots), [1, 2, 3, 4]);
});

test('chunkers replay identical TeX and the stress cases exercise the current engine', () => {
  assert.equal(cases.length, 9);
  for (const fixture of cases) {
    const input = fixture.parts.join('');
    for (const chunker of chunkers) {
      const chunks = chunksFor(fixture, chunker);
      assert.equal(chunks.join(''), input);
      assert.ok(chunks.length > 1 && chunks.every(chunk => chunk.length > 0));
      if (chunker === '1char') assert.ok(chunks.every(chunk => chunk.length === 1));
      if (chunker === '4chars') assert.ok(chunks.slice(0, -1).every(chunk => chunk.length === 4));
    }
  }
  const denominator = cases.find(fixture => fixture.id === 'denominator-long');
  const rows = [...measureStream(current, denominator, chunksFor(denominator, 'term'))];
  assert.ok(rows.at(-2).inputLength > 1000 && rows.at(-2).merrors > 0);
  assert.equal(rows.at(-1).merrors, 0);
  const macros = cases.filter(fixture => fixture.family === 'macro');
  const finals = macros.map(fixture => [...measureStream(current, fixture, chunksFor(fixture, 'term'))].at(-1));
  assert.ok(finals.every(row => row.merrors === 0 && row.outputNodes > row.inputLength));
  assert.ok(finals[2].outputNodes / finals[0].outputNodes > finals[2].inputLength / finals[0].inputLength);
});

test('JSONL replay computes the expected slopes and rejects missing updates', () => {
  const workloads = [1, 2, 4].map(size => ({
    id: `case-${size}/1char`, caseId: `case-${size}`, family: 'series', size,
    chunker: '1char', chunks: Array(size).fill('a'),
  }));
  const engines = ['quadratic', 'linear'];
  const head = { record: 'run', schema: 2, workloads, engines, repeats: 1, loadavg: [1, 2, 3] };
  const rows = workloads.flatMap(({ id, chunks }) => engines.flatMap(engine => chunks.map((_chunk, index) => ({
    record: 'update', engine, workload: id, repeat: 1,
    step: index + 1, inputLength: index + 1, chunkLength: 1,
    cpuUserUs: engine === 'quadratic' ? 2 * index + 1 : 1, cpuSystemUs: 0,
    stagesUs: index ? null : { scan: 0.5 },
    newElements: 1, reusedElements: index, childArrays: 1, newChildArrays: 1, reusedChildArrays: 0,
    newChildArraySlots: index + 1,
    elementNodes: index + 1, outputNodes: 2 * (index + 1), merrors: Number(index === 0),
  }))));
  const tail = { record: 'end', loadavg: [2, 3, 4] };
  const encode = records => records.map(row => JSON.stringify(row)).join('\n') + '\n';
  const raw = encode([head, ...rows, tail]);
  const summary = summarizeJsonl(raw);
  assert.deepEqual(summary.loadavgEnd, [2, 3, 4]);
  const [quadratic, linear] = summary.groups[0].engines;
  for (const [engine, expected] of [[quadratic, [1, 2, 1, 2]], [linear, [0, 1, 0, 1]]]) {
    Object.values(engine.slopes).forEach(({ exponent, points }, index) => {
      assert.ok(Math.abs(exponent - expected[index]) < 1e-12);
      assert.equal(points, 3);
    });
  }
  const point = quadratic.points.at(-1);
  assert.deepEqual([point.totalCpuUs, point.cpuUsPerUpdate, point.finalOutputNodes], [16, 4, 8]);
  assert.deepEqual(point.samples[0].stageTotals, { scan: { cpuUs: 0.5, updates: 1 } });
  assert.equal(point.samples[0].updatesWithError, 1);
  assert.equal(point.samples[0].totals.reusedElements, 6);
  assert.equal(point.samples[0].totals.newChildArraySlots, 10);
  const svg = renderChart(summary);
  assert.match(svg, /Final output nodes/);
  assert.match(svg, /quadratic · slope 2\.00/);
  assert.equal(svg, renderChart(summarizeJsonl(raw)));
  assert.throws(() => summarizeJsonl(encode([head, ...rows])), /complete/);
  assert.throws(() => summarizeJsonl(encode([head, ...rows.slice(0, -1), tail])), /Missing updates/);
  const legacyRows = rows.map(({ newChildArraySlots, ...row }) => row);
  assert.throws(() => summarizeJsonl(encode([head, ...legacyRows, tail])), /Invalid newChildArraySlots/);
  const legacy = summarizeJsonl(encode([{ ...head, schema: 1 }, ...legacyRows, tail]));
  assert.equal(legacy.groups[0].engines[0].points.at(-1).samples[0].totals.newChildArraySlots, undefined);
});
