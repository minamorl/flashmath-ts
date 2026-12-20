import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { panels, renderChart } from './svg.mjs';

const schema1CountFields = [
  'newElements', 'reusedElements', 'childArrays', 'newChildArrays',
  'reusedChildArrays', 'elementNodes', 'outputNodes', 'merrors',
];

function newSample(countFields) {
  return {
    updates: 0, inputLength: 0, finalOutputNodes: 0, finalMerrors: 0, updatesWithError: 0,
    cpuUserUs: 0, cpuSystemUs: 0, totalCpuUs: 0,
    totals: Object.fromEntries(countFields.map(field => [field, 0])), stageTotals: {},
  };
}

function addUpdate(point, row) {
  const sample = point.samples[row.repeat - 1];
  const chunk = point.chunks[row.step - 1];
  if (!sample || !chunk || row.step !== sample.updates + 1 ||
      row.chunkLength !== chunk.length || row.inputLength !== sample.inputLength + chunk.length) {
    throw new Error(`Invalid update sequence for ${row.engine}/${row.workload}, repeat ${row.repeat}, step ${row.step}`);
  }
  const countFields = Object.keys(sample.totals);
  for (const field of ['cpuUserUs', 'cpuSystemUs', ...countFields]) {
    if (!Number.isSafeInteger(row[field]) || row[field] < 0) throw new Error(`Invalid ${field}`);
  }

  sample.updates++;
  sample.inputLength = row.inputLength;
  sample.finalOutputNodes = row.outputNodes;
  sample.finalMerrors = row.merrors;
  sample.updatesWithError += Number(row.merrors > 0);
  sample.cpuUserUs += row.cpuUserUs;
  sample.cpuSystemUs += row.cpuSystemUs;
  sample.totalCpuUs += row.cpuUserUs + row.cpuSystemUs;
  for (const field of countFields) sample.totals[field] += row[field];
  for (const [stage, time] of Object.entries(row.stagesUs ?? {})) {
    if (!Number.isFinite(time) || time < 0) throw new Error(`Invalid timing for ${stage}`);
    const total = sample.stageTotals[stage] ??= { cpuUs: 0, updates: 0 };
    total.cpuUs += time;
    total.updates++;
  }
}

function exponent(points, xField, yField) {
  const values = points.filter(point => point[xField] > 0 && point[yField] > 0)
    .map(point => [Math.log(point[xField]), Math.log(point[yField])]);
  const count = values.length;
  if (count < 2) return { exponent: null, points: count };
  const meanX = values.reduce((sum, [x]) => sum + x, 0) / count;
  const meanY = values.reduce((sum, [, y]) => sum + y, 0) / count;
  let covariance = 0;
  let variance = 0;
  for (const [x, y] of values) {
    covariance += (x - meanX) * (y - meanY);
    variance += (x - meanX) ** 2;
  }
  return { exponent: variance === 0 ? null : covariance / variance, points: count };
}

export function summarizeJsonl(jsonl) {
  const lines = jsonl.trimEnd().split('\n');
  const meta = JSON.parse(lines[0]);
  const footer = lines.length > 1 ? JSON.parse(lines.at(-1)) : null;
  if (meta.record !== 'run' || ![1, 2].includes(meta.schema) || footer?.record !== 'end' ||
      !Number.isSafeInteger(meta.repeats) || meta.repeats < 1) {
    throw new Error('Expected a complete streaming benchmark schema 1 or 2 JSONL');
  }
  const countFields = meta.schema === 1 ? schema1CountFields : [...schema1CountFields, 'newChildArraySlots'];
  const points = new Map();
  const key = (engine, workload) => JSON.stringify([engine, workload]);
  for (const engine of meta.engines) {
    for (const { id, chunks, ...fixture } of meta.workloads) {
      points.set(key(engine, id), {
        engine, ...fixture, chunks, samples: Array.from({ length: meta.repeats }, () => newSample(countFields)),
      });
    }
  }
  for (let index = 1; index < lines.length - 1; index++) {
    const row = JSON.parse(lines[index]);
    const point = points.get(key(row.engine, row.workload));
    if (row.record !== 'update' || !point) throw new Error(`Invalid update on JSONL line ${index + 1}`);
    addUpdate(point, row);
  }

  const groups = new Map();
  for (const { engine, chunks, samples, ...fixture } of points.values()) {
    if (samples.some(sample => sample.updates !== chunks.length)) {
      throw new Error(`Missing updates for ${engine}/${fixture.caseId}/${fixture.chunker}`);
    }
    const groupKey = key(fixture.family, fixture.chunker);
    if (!groups.has(groupKey)) {
      groups.set(groupKey, { family: fixture.family, chunker: fixture.chunker, engines: [] });
    }
    const group = groups.get(groupKey);
    if (group.engines.at(-1)?.id !== engine) group.engines.push({ id: engine, points: [] });
    const average = field => samples.reduce((sum, sample) => sum + sample[field], 0) / samples.length;
    const totalCpuUs = average('totalCpuUs');
    group.engines.at(-1).points.push({
      caseId: fixture.caseId, size: fixture.size, inputLength: samples[0].inputLength,
      finalOutputNodes: average('finalOutputNodes'), updates: chunks.length,
      totalCpuUs, cpuUsPerUpdate: totalCpuUs / chunks.length, samples,
    });
  }
  for (const group of groups.values()) {
    for (const engine of group.engines) {
      engine.points.sort((a, b) => a.inputLength - b.inputLength);
      engine.slopes = Object.fromEntries(panels.map(({ x, y }) => [
        `${x}/${y}`, exponent(engine.points, x, y),
      ]));
    }
  }
  const { record, workloads, ...run } = meta;
  return { ...run, loadavgEnd: footer.loadavg, groups: [...groups.values()] };
}

export function writeReport(rawPath, outDir) {
  const summary = summarizeJsonl(readFileSync(rawPath, 'utf8'));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  writeFileSync(join(outDir, 'slopes.svg'), renderChart(summary));
}
