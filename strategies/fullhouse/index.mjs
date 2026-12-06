// Port of Advit Arora's Fullhouse decision policy. See LICENSE and README.md.
import { readFileSync } from 'node:fs'
import { encode } from './features.mjs'
import { strategy } from './model.mjs'

const charts=Object.fromEntries(Object.entries(JSON.parse(readFileSync(new URL('./short-stack.json',import.meta.url),'utf8')))
  .map(([key,hands])=>[key,new Set(hands)]))
const ranks='23456789TJQKA'
const unopenedRanges=['tier3','tier3','call_wide','tier1','tier1','tier2']

function shortStackAction(view,effective){
  const {turn,button,pot,bb,legal}=view
  const [a,b]=view.hole[turn].slice().sort((x,y)=>ranks.indexOf(y[0])-ranks.indexOf(x[0]))
  const hand=a[0]+b[0]+(a[0]===b[0]?'':a[1]===b[1]?'s':'o')
  if(!legal.call)return charts[unopenedRanges[(turn-button+6)%6]].has(hand)?4:1
  if(charts.tier1.has(hand))return 4
  const odds=legal.call/(pot+legal.call)
  const range=effective<=6*bb?(odds<0.35?'call_medium':'call_tight'):
    effective<=10*bb&&odds>=0.35?'call_medium':'call_wide'
  return charts[range].has(hand)?1:0
}

export function fullhouseMove(view,random,report){
  const {legal,street,bb,price}=view
  const {features,mask,effective,potAfterCall}=encode(view)
  let selected
  if(street===0&&effective<=12*bb){selected=shortStackAction(view,effective);if(report)report.mode='chart'}
  else{
    if(report)report.mode='net'
    const probabilities=strategy(features,mask)
    let roll=random()
    selected=1
    for(let i=0;i<probabilities.length;i++){
      if(probabilities[i]<=0)continue
      selected=i
      roll-=probabilities[i]
      if(roll<0)break
    }
  }
  if(selected===0)return {action:'fold'}
  if(selected===1||!legal.actions.includes('raise'))return {action:legal.call?'call':'check'}
  if(selected===4)return {action:'raise',to:legal.max}
  const target=price+potAfterCall*(selected===2?0.5:1)
  const rounded=Math.round(target/legal.step)*legal.step
  return {action:'raise',to:Math.min(legal.max,Math.max(legal.min,rounded))}
}
