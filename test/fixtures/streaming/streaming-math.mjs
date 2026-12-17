import {createElement} from 'react';
import {StreamingMath} from '../../../dist/react.js';

export function createRenderer(options = {}) {
  const {doneOnStep, ...parseOptions} = options;
  const hasParseOptions = Object.keys(parseOptions).length > 0;
  return ({prefix, step}) => createElement(StreamingMath, {
    tex: prefix,
    done: doneOnStep !== undefined && step >= doneOnStep,
    ...(hasParseOptions ? {options: parseOptions} : {}),
  });
}
