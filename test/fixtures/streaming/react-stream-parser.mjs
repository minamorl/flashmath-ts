import {createReactStreamParser} from '../../../dist/react.js';

export function createRenderer(options = {}) {
  const {doneOnStep, ...parseOptions} = options;
  const session = createReactStreamParser(parseOptions);
  return ({chunk, step}) => {
    const element = session.append(chunk);
    if (doneOnStep !== undefined && step >= doneOnStep) return session.finish();
    return element;
  };
}
