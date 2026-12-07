import { deck, evaluate } from './cards.mjs'
import { profiles } from './bot-strategies.mjs'
import { explainedResult } from './showdown.mjs'
export { profiles }
export const bots = Object.keys(profiles).slice(1)
export const streetNames = ['翻牌前','翻牌','转牌','河牌']
export const handNames = ['High Card','One Pair','Two Pair','Three of a Kind','Straight','Flush','Full House','Four of a Kind','Straight Flush','Royal Flush']
const total = values => values.reduce((a,b) => a+b,0)
function next(g, after, predicate) {
  for (let step=1; step<=g.ids.length; step++) {
    const seat=(after+step)%g.ids.length
    if (predicate(seat)) return seat
  }
  return -1
}
function put(g,seat,amount,action,source) {
  g.stacks[seat]-=amount
  g.bets[seat]+=amount
  g.contrib[seat]+=amount
  g.pot+=amount
  g.events.push({seat,action,amount,to:g.bets[seat],street:g.street,source})
}
export function deal({ids,stacks,sb,bb,button,hand,watch,provider,model,timeout},shuffledDeck=deck()) {
  const cards=shuffledDeck.slice()
  const g={ids, initial: [...stacks], stacks:[...stacks], sb,bb,button,hand,watch,provider,model,timeout,
    deck:cards,board:[],hole:ids.map(()=>[cards.pop(),cards.pop()]),fold:ids.map(()=>false),
    bets:ids.map(()=>0),contrib:ids.map(()=>0),last:ids.map(()=>null),vpip:ids.map(()=>false),pfr:ids.map(()=>false),
    events:[],pot:0,street:0,price:bb,raiseSize:bb,result:null}
  const small=ids.length===2?button:(button+1)%ids.length
  const big=(small+1)%ids.length
  put(g,small,Math.min(sb,g.stacks[small]),'sb','blind')
  put(g,big,Math.min(bb,g.stacks[big]),'bb','blind')
  advance(g,big)
  return g
}
function boardStreet(g) {
  g.deck.pop()
  const count=g.street===0?3:1
  for(let i=0;i<count;i++) g.board.push(g.deck.pop())
  g.street++
}
function finish(g) {
  const live=g.ids.map((_,i)=>i).filter(i=>!g.fold[i])
  const showdown=live.length>1
  if(showdown) while(g.street<3) boardStreet(g)
  const scores=g.ids.map((_,i)=>showdown&&!g.fold[i]?evaluate([...g.hole[i],...g.board]):0)
  const levels=[...new Set(g.contrib)].filter(Boolean).sort((a,b)=>a-b)
  const pots=[]
  let prior=0
  for(const level of levels) {
    const paid=g.ids.map((_,i)=>i).filter(i=>g.contrib[i]>=level)
    const amount=(level-prior)*paid.length
    prior=level
    let eligible=paid.filter(i=>!g.fold[i])
    if(!eligible.length && live.length===1) eligible=live
    const refund=paid.length===1
    const best=Math.max(...eligible.map(i=>scores[i]))
    const winners=refund?paid:eligible.filter(i=>scores[i]===best)
    if(!winners.length) throw Error('底池缺少获奖席位')
    winners.sort((a,b)=>(a-g.button-1+g.ids.length)%g.ids.length-(b-g.button-1+g.ids.length)%g.ids.length)
    // Adjacent contribution layers with identical eligibility form one pot.
    const prev=pots.at(-1)
    if(!refund && prev && !prev.refund && prev.eligible.join()===eligible.join()) prev.amount+=amount
    else pots.push({amount,eligible,winners,refund,rank:showdown&&!refund?rankName(best):null})
  }
  for(const {amount,winners,refund} of pots) {
    winners.forEach((seat,j)=>{
      const award=Math.floor(amount/winners.length)+Number(j<amount%winners.length)
      g.stacks[seat]+=award
      g.events.push({seat,action:refund?'refund':'award',amount:award,street:g.street,source:'pot'})
    })
  }
  g.result={pots,showdown,pot:g.pot}
  g.pot=0
  g.turn=null
  if(total(g.initial)!==total(g.stacks)) throw Error('筹码结算不平')
}
function rankName(score) {
  const cat=Math.floor(score/15**5)
  return handNames[cat===8 && Math.floor(score/15**4)%15===14?9:cat]
}
function advance(g,after) {
  if(g.fold.filter(x=>!x).length===1) return finish(g)
  const canAct=g.ids.map((_,i)=>i).filter(i=>!g.fold[i]&&g.stacks[i]>0)
  if(canAct.length===1) {
    const only=canAct[0]
    const opposing=g.bets.filter((_,i)=>i!==only&&!g.fold[i])
    g.price=Math.max(g.bets[only],...opposing)
  }
  const player=next(g,after,i=>canAct.includes(i)&&(g.bets[i]<g.price || (canAct.length>1 && g.last[i]===null)))
  if(player!==-1) { g.turn=player; return }
  if(g.street===3 || canAct.length<2) return finish(g)
  boardStreet(g)
  g.price=0
  g.raiseSize=g.bb
  g.bets.fill(0)
  g.last.fill(null)
  g.turn=next(g,g.button,i=>canAct.includes(i))
}
export function legal(g) {
  if(!g||g.result) return null
  const i=g.turn, call=Math.min(g.stacks[i],Math.max(0,g.price-g.bets[i]))
  const max=g.bets[i]+g.stacks[i]
  const minimum=g.price===0?g.bb:g.price+g.raiseSize
  const min=Math.min(max,Math.ceil(minimum/g.sb)*g.sb)
  const others=g.ids.some((_,j)=>j!==i&&!g.fold[j]&&g.stacks[j]>0)
  const reopened=g.last[i]===null || g.price-g.last[i]>=g.raiseSize
  return {actions:[...(call?['fold','call']:['check']),...(others&&reopened&&max>g.price?['raise']:[])],call,min,max,step:g.sb}
}
// The hero can only win the contribution layers up to their own total after calling.
// Unmatched excess in a deeper side pot is not part of their pot odds.
export function potOdds(g,observer){
  if(!g||g.result||g.fold[observer])return null
  const call=Math.min(g.stacks[observer],Math.max(0,g.price-g.bets[observer]))
  if(!call)return null
  const cap=g.contrib[observer]+call
  const pot=total(g.contrib.map(chips=>Math.min(chips,cap)))
  return {pot,call,ratio:pot/call,requiredEquity:call/(pot+call)}
}
export function valid(o,m) {
  return o?.actions.includes(m?.action) && (m.action!=='raise' || Number.isSafeInteger(m.to)&&m.to>=o.min&&m.to<=o.max&&(m.to===o.max||m.to%o.step===0))
}
export function play(g,m,source='local') {
  const o=legal(g)
  if(!valid(o,m) && !(o && source==='timeout' && m.action==='fold')) throw Error('该动作或加注金额当前不可用')
  const i=g.turn
  if(m.action==='fold') g.fold[i]=true
  if(!g.street && ['call','raise'].includes(m.action)) g.vpip[i]=true
  if(!g.street && m.action==='raise') g.pfr[i]=true
  const amount=m.action==='call'?o.call:m.action==='raise'?m.to-g.bets[i]:0
  put(g,i,amount,m.action,source)
  if(m.action==='raise') {
    g.raiseSize=Math.max(g.raiseSize,m.to-g.price)
    g.price=m.to
  }
  g.last[i]=g.price
  advance(g,i)
}
export function visible(g,observer,tableViewer=false) {
  if(!g) return null
  const {deck,hole,last,events,...shown}=g
  const spectating=tableViewer && (g.watch || (g.ids[observer]==='hero' && g.fold[observer]))
  const reveal=i=>i===observer || spectating || (g.result?.showdown&&!g.fold[i])
  return {...shown,result:tableViewer?explainedResult(g):g.result,
    hole:hole.map((cards,i)=>reveal(i)?cards:[]),events,legal:observer===g.turn?legal(g):null,
    potOdds:tableViewer&&g.ids[observer]==='hero'?potOdds(g,observer):null}
}
