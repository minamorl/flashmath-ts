import {createElement} from 'react';
import type {ReactElement,ReactNode} from 'react';
import type {MathMLNode,ParseOptions,OutputOptions} from './ast.js';
import {mathMLForOutput} from './output.js';
import {parseToMathMLAst} from './parser.js';
import {buildElementProps,computeSiblingKeys} from './stream-react.js';
/** Real React MathML elements, with no HTML injection. */
export function parseToReact(tex:string,options:ParseOptions={}):ReactElement {
  return mathMLAstToReact(parseToMathMLAst(tex,options),options);
}
export function mathMLAstToReact(ast:MathMLNode,options:OutputOptions={}):ReactElement {
  const root=mathMLForOutput(ast,options);
  const work:{node:MathMLNode;visited:boolean;key:string}[]=[{node:root,visited:false,key:String(root.start)}];
  const results:ReactNode[]=[];
  while(work.length){const {node,visited,key}=work.pop()!;
    if(!visited){
      work.push({node,visited:true,key});
      if(node.children.length){
        const keys=computeSiblingKeys(node.children);
        for(let i=node.children.length-1;i>=0;i--)work.push({node:node.children[i],visited:false,key:keys[i]});
      }
      continue;
    }
    if(node.kind==='#text'){results.push(node.text);continue;}
    const children=results.splice(results.length-node.children.length,node.children.length);
    const props=buildElementProps(node.attributes,key);
    results.push(createElement(node.kind,props,node.text?[node.text,...children]:children));
  }
  return results[0] as ReactElement;
}
