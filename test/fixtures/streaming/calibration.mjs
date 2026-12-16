import {createElement as h} from 'react';

function tree(key, offset = 0, merror = false) {
  const style = {marginLeft: 20 * offset, width: 40 + 4 * offset, height: 40 + 6 * offset};
  return h('div', {key, style}, h('math', null, h(merror ? 'merror' : 'mrow', null, h('mi', null, 'x'))));
}

export function createRenderer({replace}) {
  const stable = tree('stable');
  return ({step}) => replace ? tree(step, step - 1, step === 2) : stable;
}
