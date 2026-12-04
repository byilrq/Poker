// Port of Advit Arora's Fullhouse bot inference. See LICENSE and README.md.
import { readFileSync } from 'node:fs'

const bytes=readFileSync(new URL('./weights.bin',import.meta.url))
let offset=0
function tensor(size){
  const values=new Float32Array(size)
  for(let i=0;i<size;i++,offset+=4)values[i]=bytes.readFloatLE(offset)
  return values
}
function layer(inputs,outputs){
  return {weights:tensor(inputs*outputs),bias:tensor(outputs)}
}
function trunkLayer(inputs,outputs){
  return {...layer(inputs,outputs),scale:tensor(outputs),shift:tensor(outputs)}
}

const input=trunkLayer(51,256), hidden=trunkLayer(256,256)
const valueHidden=layer(256,128), valueOutput=layer(128,1)
const advantageHidden=layer(256,128), advantageOutput=layer(128,5)
export const equity={paired:tensor(13),suited:tensor(169),offsuit:tensor(169)}
if(offset!==bytes.length)throw Error('Invalid Fullhouse model size')

function linear(x,{weights,bias}){
  const values=new Float32Array(bias.length)
  let index=0
  for(let i=0;i<values.length;i++){
    let sum=0
    for(let j=0;j<x.length;j++)sum+=weights[index++]*x[j]
    values[i]=Math.fround(sum)+bias[i]
  }
  return values
}
function activation(values){
  for(let i=0;i<values.length;i++)if(values[i]<0)values[i]*=0.01
  return values
}
function normalizedLayer(x,layer){
  const values=linear(x,layer)
  const mean=values.reduce((sum,value)=>sum+value,0)/values.length
  const variance=values.reduce((sum,value)=>sum+(value-mean)**2,0)/values.length
  const inverse=1/Math.sqrt(variance+1e-5)
  for(let i=0;i<values.length;i++)values[i]=layer.scale[i]*(values[i]-mean)*inverse+layer.shift[i]
  return activation(values)
}

export function strategy(features,mask){
  const trunk=normalizedLayer(normalizedLayer(features,input),hidden)
  const [value]=linear(activation(linear(trunk,valueHidden)),valueOutput)
  const advantages=linear(activation(linear(trunk,advantageHidden)),advantageOutput)
  const legalCount=mask.reduce((sum,isLegal)=>sum+Number(isLegal),0)
  const average=advantages.reduce((sum,a,i)=>sum+(mask[i]?a:0),0)/legalCount
  const regrets=advantages.map((a,i)=>mask[i]?Math.max(0,value+a-average):0)
  const total=regrets.reduce((sum,a)=>sum+a,0)
  return total>0?regrets.map(a=>a/total):Float32Array.from(mask,allowed=>Number(allowed)/legalCount)
}
