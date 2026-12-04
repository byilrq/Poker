import { categoryUnit, evaluateFast } from './hand-rank.mjs'

export const clamp=(x,lo,hi)=>Math.max(lo,Math.min(hi,x))
const strengthTable=new Float32Array(52*52)
for(let a=0;a<52;a++)for(let b=0;b<52;b++){
  const high=Math.max(a>>2,b>>2), low=Math.min(a>>2,b>>2)
  strengthTable[a*52+b]=high===low?0.53+high*0.035:
    0.12+high*0.025+low*0.014+((a&3)===(b&3)?0.085:0)+Math.max(0,3-high+low)*0.018+
    (low>=8?0.055:0)+(high===12?0.035:0)
}

export const preflopStrength=(a,b)=>strengthTable[a*52+b]

export function analyzeBoard(cards){
  let ranks=0,suitCounts=0,top=0
  for(const card of cards){
    const rank=card>>2
    ranks|=1<<rank
    suitCounts+=1<<((card&3)*3)
    top=Math.max(top,rank)
  }
  return {cards,ranks,suitCounts,top,score:cards.length===5?evaluateFast(cards):0}
}

const madeValue=[0.12,0.36,0.63,0.78,0.90,0.94,0.97,0.99,1]
export function postflopStrength(board,a,b,score=evaluateFast(board.cards,a,b)){
  const category=Math.trunc(score/categoryUnit), primary=Math.trunc(score/50625)%15-2
  const ra=a>>2,rb=b>>2,sa=a&3,sb=b&3,high=Math.max(ra,rb)
  if(board.cards.length===5&&score===board.score)return category>=4?0.48:0.12
  let strength=madeValue[category]
  if(category===0)strength+=high*0.009
  if(category===1){
    if(primary===ra||primary===rb)strength+=primary>=board.top?0.18:-0.035
    else strength-=0.12
    strength+=high*0.004
  }
  if(board.cards.length<5&&category<4){
    const suits=board.suitCounts+(1<<(sa*3))+(1<<(sb*3))
    if(((suits>>>(sa*3))&7)===4||((suits>>>(sb*3))&7)===4)strength+=0.18
    const hole=(1<<ra)|(1<<rb)
    const original=board.ranks|hole, mask=(original<<1)|(original>>>12)
    for(let i=0;i<=9;i++){
      const run=(mask>>>i)&31
      const missing=31^run
      if((missing&(missing-1))===0&&((hole<<1)&(31<<i))){strength+=0.095;break}
    }
  }
  return Math.min(1,strength)
}

// Only keep the strongest information at each street. A check followed by a
// raise is one line, not two independent observations about the same cards.
export function opponentRanges(view,board,tendencies){
  const {ids,events,turn,button,fold}=view
  const boards=[null,analyzeBoard(board.slice(0,3)),analyzeBoard(board.slice(0,4)),analyzeBoard(board)]
  const lines=ids.map(()=>Array(4).fill(null))
  let pot=0,preflopRaises=0
  for(const event of events){
    const {seat,action,amount,street}=event
    if(action==='call'||action==='raise'||(action==='check'&&!lines[seat][street])){
      lines[seat][street]={action,pressure:Math.min(1.5,amount/Math.max(view.bb,pot)),raised:preflopRaises>0}
    }
    if(street===0&&action==='raise')preflopRaises++
    pot+=amount
  }
  return ids.flatMap((id,seat)=>{
    if(seat===turn||fold[seat])return []
    const early=ids.length>2&&((seat-button-3+ids.length)%ids.length)<ids.length-3
    const stats=tendencies?.[id],sampleWeight=stats?stats.hands/(stats.hands+40):0
    const looseness=stats?clamp((stats.vpip-0.34)*sampleWeight,-0.14,0.22):0
    const preflop=lines[seat][0]
    let floor=early?0.45:0.36, bias=0.5
    if(preflop?.action==='raise'){
      floor+=preflop.raised?0.31:0.20
      bias=0.84
    }else if(preflop?.action==='call'){
      floor+=preflop.raised?0.09:0.01
      bias=0.69
    }
    const stages=lines[seat].slice(1).flatMap((line,i)=>{
      if(!line||line.action==='check')return []
      const raises=line.action==='raise'
      return [{board:boards[i+1],floor:(raises?0.37:0.24)+line.pressure*0.17,bias:raises?0.77:0.66}]
    })
    const foldBias=stats?.foldToRaise===undefined?0:(stats.foldToRaise-0.5)*sampleWeight*0.20
    return [{seat, floor:floor-looseness, bias, stages, foldBias, looseness}]
  })
}

export function rangeWeight(model,a,b){
  const preflop=preflopStrength(a,b)
  let weight=1-model.bias*(1-clamp((preflop-model.floor+0.20)/0.4,0,1))
  for(const stage of model.stages){
    const strength=postflopStrength(stage.board,a,b)
    weight*=1-stage.bias*(1-clamp((strength-stage.floor+0.18)/0.36,0,1))
  }
  return Math.max(0.045,weight)
}
