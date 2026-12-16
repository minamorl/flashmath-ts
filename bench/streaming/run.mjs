import { closeSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { cases, chunkers, chunksFor } from './cases.mjs';
import { writeReport } from './report.mjs';

const usage = `Usage
  node bench/streaming/run.mjs measure --out DIR [--engine current|FILE] [--case ID]
      [--chunker ${chunkers.join('|')}] [--repeat N] [--warmup N]
  node bench/streaming/run.mjs report --raw FILE --out DIR

Repeat --engine, --case and --chunker to select several values.\n`;

function select(all, requested, getId) {
  if (!requested) return all;
  for (const id of requested) {
    if (!all.some(value => getId(value) === id)) throw new Error(`Unknown selection: ${id}`);
  }
  return all.filter(value => requested.includes(getId(value)));
}

function integer(flag, value, min) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min) {
    throw new Error(`--${flag} requires an integer of at least ${min}`);
  }
  return number;
}

async function measure(values) {
  const repeats = integer('repeat', values.repeat, 1);
  const warmups = integer('warmup', values.warmup, 0);
  const selectedCases = select(cases, values.case, fixture => fixture.id);
  const selectedChunkers = select(chunkers, values.chunker, chunker => chunker);
  if (typeof process.threadCpuUsage !== 'function') {
    throw new Error('Measuring requires Node.js with process.threadCpuUsage (22.19+ or 23.9+)');
  }
  const { measureStream } = await import('./meter.mjs');
  const { version: react } = await import('react');
  const engines = [];
  for (const path of values.engine ?? ['current']) {
    const url = path === 'current' ? new URL('./current.mjs', import.meta.url) : pathToFileURL(resolve(path));
    const { default: engine } = await import(url);
    if (typeof engine?.id !== 'string' || !/^[\w.-]+$/.test(engine.id) || typeof engine.create !== 'function') {
      throw new TypeError(`${path} must export a default engine with an id and create(fixture)`);
    }
    if (engines.some(value => value.id === engine.id)) throw new Error(`Duplicate engine id: ${engine.id}`);
    engines.push(engine);
  }
  const workloads = selectedCases.flatMap(fixture => selectedChunkers.map(chunker => ({
    id: `${fixture.id}/${chunker}`, caseId: fixture.id, family: fixture.family, size: fixture.size,
    chunker, chunks: chunksFor(fixture, chunker),
  })));

  mkdirSync(values.out, { recursive: true });
  const rawPath = join(values.out, 'raw.jsonl');
  const fd = openSync(rawPath, 'wx');
  const write = row => writeFileSync(fd, JSON.stringify(row) + '\n');
  try {
    write({
      record: 'run', schema: 2, ts: new Date().toISOString(), node: process.version, react,
      reactMode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
      cpuModel: cpus()[0]?.model, availableParallelism: availableParallelism(), loadavg: loadavg(),
      clock: 'process.threadCpuUsage', repeats, warmups, engines: engines.map(engine => engine.id), workloads,
    });
    for (const workload of workloads) {
      const { id, caseId, family, size, chunks } = workload;
      const fixture = Object.freeze({ id: caseId, family, size });
      for (const engine of engines) {
        for (let pass = 0; pass < warmups; pass++) {
          for (const _row of measureStream(engine, fixture, chunks)) { /* warm up without recording */ }
        }
      }
      for (let repeat = 1; repeat <= repeats; repeat++) {
        // Rotate the first engine across repeats so it does not always run first.
        for (let index = 0; index < engines.length; index++) {
          const engine = engines[(repeat - 1 + index) % engines.length];
          const rows = [];
          for (const sample of measureStream(engine, fixture, chunks)) {
            rows.push(JSON.stringify({ record: 'update', engine: engine.id, workload: id, repeat, ...sample }));
          }
          writeFileSync(fd, rows.join('\n') + '\n');
        }
      }
    }
    write({ record: 'end', loadavg: loadavg() });
  } finally {
    closeSync(fd);
  }
  writeReport(rawPath, values.out);
}

async function main([command, ...args]) {
  if (!command || command === '--help' || args.includes('--help')) {
    process.stdout.write(usage);
    return;
  }
  const options = { out: { type: 'string' } };
  if (command === 'measure') Object.assign(options, {
    engine: { type: 'string', multiple: true }, case: { type: 'string', multiple: true },
    chunker: { type: 'string', multiple: true }, repeat: { type: 'string', default: '3' },
    warmup: { type: 'string', default: '1' },
  });
  else if (command === 'report') options.raw = { type: 'string' };
  else throw new Error(`Unknown command: ${command}`);

  const { values } = parseArgs({ args, options });
  if (!values.out) throw new Error('--out is required');
  if (command === 'measure') return measure(values);
  if (!values.raw) throw new Error('--raw is required');
  writeReport(values.raw, values.out);
}

await main(process.argv.slice(2));
