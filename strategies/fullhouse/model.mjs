// Port of Advit Arora's Fullhouse bot inference. See LICENSE and README.md.
import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'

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

// 输入维随特征集变化（51 → 51+N），但权重文件里没有头部信息，于是**按文件尺寸反解**：
// 输入层之后所有张量的 float 数是固定的（顺序与下面读取一致）
const AFTER_INPUT=(256*256+256+2*256)   // hidden trunk(W,B,scale,shift)
  +(256*128+128)+(128*1+1)              // value hidden + output
  +(256*128+128)+(128*5+5)              // advantage hidden + output
  +13+169+169                           // equity{paired,suited,offsuit}
if(bytes.length%4)throw Error('Invalid Fullhouse model size')
// 输入层 = W(input*256) + B/scale/shift 各 256
const INPUT_DIM=(bytes.length/4-AFTER_INPUT-3*256)/256
if(!Number.isInteger(INPUT_DIM)||INPUT_DIM<1)throw Error(
  `Invalid Fullhouse model size: ${bytes.length}B 反解不出合法输入维（${INPUT_DIM}）`)
// **反解必须配白名单**：scp 中断产生的「少 1024 整数倍」的文件长度也能反解出合法整数，
// 只校验整除性会静默加载一个乱码网络（healthz 正常、机器人乱打、日志无痕）。
// 扩特征时：features.mjs 改 INPUT_DIM 的同时在这里加一个数（train/test-weights-dim.mjs 会两侧对齐验）。
const KNOWN_INPUT_DIMS=[51,59]   // 51=移植权重，59=含 8 个对手特征
if(!KNOWN_INPUT_DIMS.includes(INPUT_DIM))throw Error(
  `Invalid Fullhouse model size: ${bytes.length}B 反解出 inputDim=${INPUT_DIM}，已知维度只有 ${KNOWN_INPUT_DIMS.join('/')}`
  +'（文件可能被截断；若是故意扩特征，请同步 model.mjs 的 KNOWN_INPUT_DIMS 与 features.mjs 的 INPUT_DIM）')
// 同目录有 MODEL-META.json 就再对一遍 inputDim 与 sha256：半途中断的上传会在这里当场失败，
// 而不是等机器人在牌桌上打出奇怪动作才发现。备份回滚时两个文件必须同批。
{
  const metaUrl=new URL('./MODEL-META.json',import.meta.url)
  if(existsSync(metaUrl))try{
    const meta=JSON.parse(readFileSync(metaUrl,'utf8'))
    if(meta.inputDim!==INPUT_DIM)throw Error(`MODEL-META.json 说 inputDim=${meta.inputDim}，weights.bin 反解出 ${INPUT_DIM}`)
    if(meta.sha256&&createHash('sha256').update(bytes).digest('hex')!==meta.sha256)throw Error(
      'weights.bin 与 MODEL-META.json 记录的 sha256 不符（文件损坏或未同批部署）')
  }catch(error){
    if(/inputDim|sha256/.test(error.message))throw error
    throw Error('MODEL-META.json 解析失败：'+error.message)
  }
}
// 训练侧导出新权重时：新文件大小 = (AFTER_INPUT + 3*256 + inputDim*256)*4
export const MODEL_INPUT_DIM=INPUT_DIM

const input=trunkLayer(INPUT_DIM,256), hidden=trunkLayer(256,256)
const valueHidden=layer(256,128), valueOutput=layer(128,1)
const advantageHidden=layer(256,128), advantageOutput=layer(128,5)
export const equity={paired:tensor(13),suited:tensor(169),offsuit:tensor(169)}
if(offset!==bytes.length)throw Error('Invalid Fullhouse model size')

function linear(x,{weights,bias}){
  const outputs=bias.length, inputs=weights.length/outputs
  const values=new Float32Array(outputs)
  let index=0
  for(let i=0;i<outputs;i++){
    let sum=0
    for(let j=0;j<inputs;j++)sum+=weights[index++]*x[j]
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
  // 特征比模型输入维长 = 新特征还没训练进这份权重（扩特征与新权重分两次交付的过渡期）：
  // 只取前 MODEL_INPUT_DIM 维，行为与扩维之前逐字节相同。比模型短是真错，抛出来。
  if(features.length<MODEL_INPUT_DIM)throw Error(`特征维度 ${features.length} < 模型输入维 ${MODEL_INPUT_DIM}`)
  const x=features.length===MODEL_INPUT_DIM?features:features.subarray(0,MODEL_INPUT_DIM)
  const trunk=normalizedLayer(normalizedLayer(x,input),hidden)
  const [value]=linear(activation(linear(trunk,valueHidden)),valueOutput)
  const advantages=linear(activation(linear(trunk,advantageHidden)),advantageOutput)
  const legalCount=mask.reduce((sum,isLegal)=>sum+Number(isLegal),0)
  const average=advantages.reduce((sum,a,i)=>sum+(mask[i]?a:0),0)/legalCount
  const regrets=advantages.map((a,i)=>mask[i]?Math.max(0,value+a-average):0)
  const total=regrets.reduce((sum,a)=>sum+a,0)
  return total>0?regrets.map(a=>a/total):Float32Array.from(mask,allowed=>Number(allowed)/legalCount)
}
