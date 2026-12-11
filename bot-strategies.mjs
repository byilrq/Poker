import { botStylePresets, defaultBotStyles } from './strategies/profiles.mjs'
import { weightedMove } from './strategies/weighted.mjs'
import { fullhouseMove } from './strategies/fullhouse/index.mjs'
import { metacapMove, warmMetacap } from './strategies/metacap/index.mjs'

export const strategyEngine='weighted'
export const strategyOptions={[strategyEngine]:'加权范围＋混合策略'}
const handBudgetMs=850
const actionBudgetMs=65

// Tune the six opponents here. Margins are fractions of equity, frequencies
// are probabilities, and betPot is the normal fraction of the pot to bet.
export const strategyVersion = 3
export const profiles = {
  hero:   { icon:'闲', name:'闲', style:'你的席位' },
  turtle: { icon:'🐊', avatar:'avatars/crocodile.png', avatarVersion:3, name:'鳄', style:'紧弱', callMargin:0.105, valueMargin:0.22, valueFreq:0.48, bluffFreq:0.012, drawFreq:0.05, betPot:0.45 },
  eagle:  { icon:'🐍', avatar:'avatars/king-cobra.png', avatarVersion:5, name:'蛇', style:'紧凶', callMargin:0.065, valueMargin:0.13, valueFreq:0.85, bluffFreq:0.045, drawFreq:0.32, betPot:0.62 },
  bear:   { icon:'🐻', avatar:'avatars/bear.png', name:'熊', style:'松被动', callMargin:-0.105,valueMargin:0.25, valueFreq:0.34, bluffFreq:0.009, drawFreq:0.04, betPot:0.40 },
  fox:    { icon:'🦊', avatar:'avatars/fox.png', name:'狐', style:'松凶', callMargin:-0.035,valueMargin:0.12, valueFreq:0.72, bluffFreq:0.17,  drawFreq:0.65, betPot:0.65 },
  tiger:  { icon:'🐯', avatar:'avatars/tiger.png', avatarVersion:1, name:'虎', style:'强压', callMargin:0.005, valueMargin:0.09, valueFreq:0.94, bluffFreq:0.14,  drawFreq:0.53, betPot:0.90 },
  owl:    { icon:'🦉', avatar:'avatars/owl.png', avatarVersion:3, name:'鸮', style:'均衡', callMargin:0.020, valueMargin:0.14, valueFreq:0.68, bluffFreq:0.065, drawFreq:0.37, betPot:0.58 },
}

export function handStrategies(ids, styles, memoryForAll=false) {
  if(ids.some(id=>styles[id]==='metacap'))warmMetacap()
  return Object.fromEntries(ids.filter(id=>Object.hasOwn(defaultBotStyles,id)).map(id=>{
    const style=styles[id]
    return [id,{...profiles[id],...botStylePresets[style],version:strategyVersion,useMemory:memoryForAll}]
  }))
}

export function decisionTendencies(view,id) {
  return view.strategies?.[id]?.useMemory===false?undefined:view.tendencies
}

function localDecision(view,preset,tendencies,random,deadline,context){
  if(preset.engine==='fullhouse'&&view.ids.length===6&&performance.now()<deadline){
    const report={engine:'fullhouse'}
    const move=fullhouseMove(view,random,report,tendencies)
    return {move,style:preset.style,report}
  }
  let report
  if(preset.engine==='metacap'){
    report={engine:'metacap'}
    const move=metacapMove(view,deadline,context,report)
    if(move)return {move,style:preset.style,report:{engine:'metacap'}}
    report.engine='weighted-tight'
  }else if(preset.engine==='fullhouse')
    report={engine:'weighted-balanced',reason:view.ids.length!==6?'not-6max':'over-budget'}
  const fallback=preset.engine==='fullhouse'?botStylePresets.balanced:
    preset.engine==='metacap'?botStylePresets.tight:preset
  return {move:weightedMove(view,preset,tendencies,random,deadline,report),style:fallback.style,report}
}

export function timedLocalMove(game,view,random=Math.random,context) {
  const id=view.ids[view.turn], preset=view.strategies?.[id]??profiles[id]
  const start=performance.now(),spent=game.strategyMs??0
  const deadline=start+Math.min(actionBudgetMs,handBudgetMs-spent)
  const {move,report}=localDecision(view,preset,decisionTendencies(view,id),random,deadline,context)
  const ms=performance.now()-start
  game.strategyMs=spent+ms
  if(report)context?.record?.({...report,ms})
  return move
}

export function trainingDecision(view,style,room,profile,players){
  return localDecision(view,botStylePresets[style],view.adaptive?view.tendencies:undefined,
    Math.random,performance.now()+actionBudgetMs,{table:'training:'+room,profile,players})
}
