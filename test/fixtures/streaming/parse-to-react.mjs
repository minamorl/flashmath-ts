import {parseToReact} from '../../../dist/react.js';

export function createRenderer(options) {
  return ({prefix}) => parseToReact(prefix, options);
}
