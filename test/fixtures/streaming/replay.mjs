import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {chromium} from '../native-layout/node_modules/playwright/index.mjs';

const fixtureDir = fileURLToPath(new URL('.', import.meta.url));
const defaultAdapter = join(fixtureDir, 'parse-to-react.mjs');
const viewport = {width: 900, height: 240};

export async function replayStreaming({chunks, options = {}, screenshotSteps = [], outputDir, adapterPath = defaultAdapter}) {
  if (!Array.isArray(chunks) || !chunks.length || chunks.some(chunk => typeof chunk !== 'string')) {
    throw Error('chunks must be a non-empty array of strings');
  }
  if (!Array.isArray(screenshotSteps) || screenshotSteps.some(step => !Number.isInteger(step) || step < 1 || step > chunks.length)) {
    throw Error('screenshotSteps must contain 1-based update numbers within chunks');
  }

  const {outputFiles} = await build({
    stdin: {
      contents: `import {install} from './client.mjs';
        import {createRenderer} from ${JSON.stringify(resolve(adapterPath))};
        install(createRenderer);`,
      resolveDir: fixtureDir,
    },
    bundle: true,
    minify: true,
    outfile: 'fixture.js',
    write: false,
    loader: {'.woff2': 'dataurl'},
    define: {'process.env.NODE_ENV': '"production"'},
  });
  const script = outputFiles.find(file => file.path.endsWith('.js')).text;
  const style = outputFiles.find(file => file.path.endsWith('.css')).text;
  const selected = new Set(screenshotSteps);
  await mkdir(dirname(resolve(outputDir)), {recursive: true});
  await mkdir(outputDir);

  const updates = [];
  const consoleMessages = [];
  const pageErrors = [];
  const browser = await chromium.launch();
  let trace;
  try {
    const page = await browser.newPage({viewport, deviceScaleFactor: 1, offline: true});
    page.on('console', message => consoleMessages.push({type: message.type(), text: message.text()}));
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.setContent('<!doctype html><html lang="en"><meta charset="utf-8"><title>Flashmath streaming replay</title><main id="formula"></main></html>');
    await page.addStyleTag({content: style});
    await page.addScriptTag({content: script});
    const react = await page.evaluate(options => {
      window.streamingHarness.start(options);
      return window.streamingHarness.react;
    }, options);

    for (const chunk of chunks) {
      const update = await page.evaluate(chunk => window.streamingHarness.update(chunk), chunk);
      if (selected.has(update.step)) {
        update.screenshot = `step-${String(update.step).padStart(4, '0')}.png`;
        await page.screenshot({path: join(outputDir, update.screenshot), fullPage: true});
      }
      updates.push(update);
    }
    if (pageErrors.length) throw Error(`Browser errors: ${pageErrors.join('\n')}`);
    trace = {chromium: browser.version(), react, viewport, options, consoleMessages, updates};
  } finally {
    await browser.close();
  }

  await writeFile(join(outputDir, 'trace.json'), `${JSON.stringify(trace, null, 2)}\n`);
  return trace;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [input, outputDir, adapterPath, ...extra] = process.argv.slice(2);
  if (!input || !outputDir || extra.length) {
    console.error('Usage: node test/fixtures/streaming/replay.mjs INPUT.json NEW_OUTPUT_DIR [ADAPTER.mjs]');
    process.exitCode = 2;
  } else {
    const fixture = JSON.parse(await readFile(input, 'utf8'));
    const trace = await replayStreaming({...fixture, outputDir, adapterPath});
    console.log(`screen_run: Chromium ${trace.chromium} / React ${trace.react} (production profiling)`);
    for (const {step, prefix, nodes, merrorCount, profiler, screenshot} of trace.updates) {
      console.log(JSON.stringify({step, prefix, nodes, merrorCount, profiler, screenshot}));
    }
    console.log(`trace: ${resolve(outputDir, 'trace.json')}`);
  }
}
