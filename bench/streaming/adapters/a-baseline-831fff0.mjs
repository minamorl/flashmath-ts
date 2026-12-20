import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const target = process.env.FLASHMATH_BASELINE_REACT;
if (!target) {
  throw new Error('Set FLASHMATH_BASELINE_REACT to the built 831fff0 dist/react.js path');
}
const { parseToReact } = await import(pathToFileURL(resolve(target)).href);

export default {
  id: 'A-831fff0-batch',
  create() {
    let prefix = '';
    return {
      update(chunk) {
        prefix += chunk;
        return { element: parseToReact(prefix) };
      },
    };
  },
};
