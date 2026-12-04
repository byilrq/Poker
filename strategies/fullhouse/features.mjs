// Port of Advit Arora's 51-feature encoding. See LICENSE and README.md.
import { cardId, categoryUnit, evaluateFast } from '../hand-rank.mjs'
import { equity } from './model.mjs'

const windows=Array.from({length:9},(_,i)=>Array.from({length:5},(_,j)=>i+j))
windows.push([12,0,1,2,3])
const rank=card=>card>>2
const suit=card=>card&3

// eval7 stores the category followed by five zero-based rank nibbles.
function eval7Strength(board,a,b){
  const score=evaluateFast(board,a,b)
  const category=Math.floor(score/categoryUnit)
  let bits=category<<24
  for(let i=0;i<5;i++){
    const digit=Math.floor(score/15**(4-i))%15
    bits|=Math.max(0,digit-2)<<(16-i*4)
  }
  return bits/135004160
}

function drawFeatures(f,board,a,b){
  const suits=[[],[],[],[]]
  const cards=[...board,a,b]
  for(const card of cards)suits[suit(card)].push(rank(card))
  const flushSuit=suits.findIndex(ranks=>ranks.length===4)
  f[2]=Number(flushSuit>=0)
  if(flushSuit>=0){
    const high=Math.max(...suits[flushSuit])
    f[6]=Number([a,b].some(card=>suit(card)===flushSuit&&rank(card)===high))
  }
  const present=new Set(cards.map(rank)), outs=new Set()
  for(const window of windows){
    const missing=window.filter(r=>!present.has(r))
    if(missing.length===1)outs.add(missing[0])
  }
  f[3]=Number(outs.size>=2)
  f[4]=Number(outs.size===1)
  f[5]=(outs.size*4+(flushSuit<0?0:9-Math.min(outs.size,2)))/20
}

function streetAggression(view){
  const {street,events,bb,price}=view
  let count=0, last=-1, fullRaise=bb, previous=street===0?bb:0
  for(const e of events){
    if(e.street!==street||e.action!=='raise')continue
    if(e.to-previous>=fullRaise){
      fullRaise=e.to-previous
      count++
      last=e.seat
    }
    previous=e.to
  }
  if(count===0&&price>(street===0?bb:0))count=1
  return {count,last,fullRaise}
}

export function encode(view){
  const {turn,street,button,ids,pot,bb,stacks,fold,bets,contrib,price,legal}=view
  const [a,b]=view.hole[turn].map(cardId)
  const board=view.board.map(cardId)
  const high=Math.max(rank(a),rank(b)), low=Math.min(rank(a),rank(b)), suited=suit(a)===suit(b)
  const f=new Float32Array(51)
  f[0]=high===low?equity.paired[high]:(suited?equity.suited:equity.offsuit)[high*13+low]
  if(board.length){
    f[1]=eval7Strength(board,a,b)
    if(street<3)drawFeatures(f,board,a,b)
    const ranks=board.map(rank), present=new Set(ranks)
    f[12]=Number(present.size<board.length)
    f[13]=Number(board.every(card=>suit(card)===suit(board[0])))
    f[14]=ranks.filter(r=>r>high).length/5
    let close=0
    for(let i=0;i<ranks.length;i++)for(let j=0;j<i;j++)if(Math.abs(ranks[i]-ranks[j])<=2)close++
    f[15]=2*close/(ranks.length*(ranks.length-1))
    f[16]=Number(windows.some(window=>window.filter(r=>present.has(r)).length>=3))
  }
  f[7]=high/12
  f[8]=low/12
  f[9]=Number(suited)
  f[10]=Number(high===low)
  f[11]=high===low?0:(high-low-1)/12
  f[17+street]=1
  f[21+(turn-button+ids.length)%ids.length]=1

  const scale=100*bb, potFloor=Math.max(pot,bb/100)
  const owed=Math.max(0,price-bets[turn])
  const myStack=stacks[turn]
  const opponents=stacks.flatMap((stack,i)=>i!==turn&&!fold[i]?[{stack,bet:bets[i],paid:contrib[i]}]:[])
    .sort((x,y)=>y.stack-x.stack)
  f[27]=pot/scale
  f[28]=myStack/scale
  f[29]=Math.min(10,Math.min(myStack,...opponents.map(player=>player.stack))/potFloor)/10
  f[30]=owed>0?owed/(pot+owed):0
  opponents.forEach((player,i)=>{f[31+i]=player.stack/scale})
  const {count,last,fullRaise}=streetAggression(view)
  f[36]=Math.min(count,4)/4
  f[37]=Number(count>0)
  f[38]=Number(last===turn)
  f[39]=bets[turn]/scale
  f[40]=contrib[turn]/scale
  f[41]=price/potFloor
  f[42]=owed/Math.max(myStack,bb/100)
  f[43]=Math.max(0,...opponents.map(player=>player.bet))/scale
  f[44]=Math.max(0,...opponents.map(player=>player.paid))/scale
  f[45]=(1+opponents.length)/6

  const effective=Math.min(myStack,opponents[0]?.stack||myStack)
  const canRaise=legal.actions.includes('raise')
  const potAfterCall=pot+owed
  const betRoom=myStack-owed
  const mask=[Boolean(legal.call),true,
    canRaise&&potAfterCall/2>=fullRaise&&betRoom>potAfterCall/2,
    canRaise&&potAfterCall>=fullRaise&&betRoom>potAfterCall,
    canRaise&&effective/potFloor<4]
  f.set(mask.map(Number),46)
  return {features:f,mask,effective,owed,potAfterCall}
}
