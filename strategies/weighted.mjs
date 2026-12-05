import { cardId, categoryUnit, evaluateFast } from './hand-rank.mjs'
import { analyzeBoard, clamp, opponentRanges, postflopStrength, preflopStrength, rangeWeight } from './ranges.mjs'

const runoutCards=Array.from({length:52},(_,i)=>i)

function preflopMoves(view,preset,a,b){
  const {turn,button,ids,price,bb,events,legal,pot}=view
  const strength=preflopStrength(a,b)
  const count=events.filter(e=>e.street===0&&e.action==='raise').length
  const position=(turn-button+ids.length)%ids.length
  const late=ids.length===2||position===0||position>=ids.length-2
  const opening=ids.length===2?0.43:late?0.49:0.55
  const odds=legal.call/Math.max(bb,pot+legal.call)
  const callFloor=count?0.39+0.26*odds+Math.min(0.21,count*0.061):ids.length===2?0.33:opening-0.06
  const raiseFloor=count?0.64+Math.min(0.24,count*0.058):opening
  return {
    call:price===bb&&legal.call<=bb/2&&ids.length>2||strength>=callFloor+preset.callMargin*0.65,
    raise:strength>=raiseFloor+preset.callMargin*0.55,
  }
}

function candidates(view,preflop){
  const {turn,legal,pot,price,bb,bets,stacks,fold,street}=view
  const moves=legal.call?[{action:'fold'},...(preflop?.call===false?[]:[{action:'call'}])]:[{action:'check'}]
  if(!legal.actions.includes('raise')||preflop?.raise===false)return moves
  const effective=Math.max(...stacks.map((stack,i)=>i===turn||fold[i]?0:stack+bets[i]))
  const upper=Math.min(legal.max,Math.max(legal.min,effective))
  const amounts=street===0&&price===bb?[2.3*bb,3*bb,4*bb]:[0.33,0.67,1].map(f=>price+(pot+legal.call)*f)
  if(upper-price<=2*(pot+legal.call))amounts.push(upper)
  for(const amount of amounts){
    const rounded=amount>=legal.max?legal.max:Math.round(amount/legal.step)*legal.step
    const largest=upper===legal.max?upper:Math.floor(upper/legal.step)*legal.step
    const to=clamp(rounded,legal.min,Math.max(legal.min,largest))
    if(!moves.some(m=>m.to===to))moves.push({action:'raise',to})
  }
  return moves
}

function take(pool,index){
  const card=pool[index]
  pool[index]=pool.at(-1)
  pool.pop()
  return card
}

function sampleHand(pool,model,random){
  for(let attempt=0;attempt<16;attempt++){
    const a=Math.floor(random()*pool.length)
    let b=Math.floor(random()*(pool.length-1))
    if(b>=a)b++
    if(attempt===15||random()<rangeWeight(model,pool[a],pool[b])){
      return [take(pool,Math.max(a,b)),take(pool,Math.min(a,b))]
    }
  }
}

function callProbability(fit,model,paid,pot,street,spr){
  const odds=paid/(pot+paid)
  const sizePressure=paid/pot
  const floor=(street===0?0.41:0.28)+odds*0.62+Math.min(sizePressure,1.8)*0.10
  const pressure=Math.min(0.08,spr*0.022)
  return clamp(0.59+(fit-floor)*1.48-pressure-model.foldBias+model.looseness*0.35,0.04,0.98)
}

// Include each contribution layer the acting seat can win. Folded chips stay
// in the layer, and unmatched hero contributions are returned at full value.
function payout(paid,live,scores,hero){
  let value=0, lower=0
  const limit=paid[hero], rank=scores[hero]
  while(lower<limit){
    let upper=limit, count=0, ties=1
    for(let i=0;i<paid.length;i++){
      if(paid[i]<=lower)continue
      upper=Math.min(upper,paid[i])
      count++
      if(i===hero||!live[i])continue
      if(scores[i]>rank)ties=0
      else if(scores[i]===rank&&ties)ties++
    }
    if(ties)value+=(upper-lower)*count/ties
    lower=upper
  }
  return value
}

function actionPlans(view,models,moves){
  const {turn,contrib,fold,bets,stacks,street,legal,pot,price,bb}=view
  const others=Math.max(...models.map(model=>stacks[model.seat]))
  const spr=Math.min(stacks[turn],others)/Math.max(pot,bb)
  return moves.map(move=>{
    if(move.action==='fold')return {move,total:0}
    const additional=move.action==='raise'?move.to-bets[turn]:legal.call
    const target=move.to??price
    const possible=models.map(model=>Math.min(stacks[model.seat],Math.max(0,target-bets[model.seat])))
    return {move,additional,possible,pot:Math.max(bb,pot+additional),spr,street,
      paid:[...contrib],live:fold.map(value=>!value),total:0}
  })
}

function scoreAction(plan,view,models,strength,scores,rolls){
  if(plan.move.action==='fold')return 0
  const {paid,live,possible,additional}=plan
  paid[view.turn]=view.contrib[view.turn]+additional
  for(let i=0;i<models.length;i++){
    const {seat}=models[i], amount=possible[i]
    live[seat]=amount===0||rolls[i]<callProbability(strength[i],models[i],amount,plan.pot,plan.street,plan.spr)
    paid[seat]=view.contrib[seat]+(live[seat]?amount:0)
  }
  return payout(paid,live,scores,view.turn)-additional
}

function choose(plans,view,preset,samples,random,allowRaise){
  const {pot,bb,legal,street}=view
  // A share of raw equity is lost when out of position and facing future bets.
  const oddsMargin=preset.callMargin*0.50
  const variancePenalty=(preset.betPot>0.6?0.016:0.033)*Math.max(bb,pot)
  const position=(view.turn-view.button-1+view.ids.length)%view.ids.length
  const optimalPosition=position/(view.ids.length-1)
  const potFraction=street===3?0:Math.max(0,0.04-0.028*optimalPosition)
  const scores=plans.map(({move,total,additional})=>{
    if(move.action==='fold')return 0
    if(move.action==='raise'&&!allowRaise)return -Infinity
    const drawdown=move.action==='raise'?variancePenalty*(additional/Math.max(bb,pot)):0
    const competing=move.action==='raise'?Math.max(0,oddsMargin)*pot:oddsMargin*(move.action==='call'?pot:0)
    const realism=potFraction*Math.max(0,total/samples+additional)
    return total/samples-competing-drawdown-realism
  })
  const best=Math.max(...scores)
  const tolerance=Math.min(bb*0.55,Math.max(bb*0.13,pot*0.019))
  const weights=scores.map((score,i)=>{
    if(best-score>tolerance)return 0
    const action=plans[i].move.action
    const prior=action==='raise'?preset.valueFreq:action==='fold'&&legal.call?0.9:1
    return prior*Math.exp(-3*(best-score)/tolerance)
  })
  let roll=random()*weights.reduce((a,b)=>a+b,0)
  for(let i=0;i<weights.length;i++){
    roll-=weights[i]
    if(roll<0)return plans[i].move
  }
  return plans[scores.indexOf(best)].move
}

function postflopRaise(view,preset,models,board,a,b,equity,random){
  const score=evaluateFast(board.cards,a,b), category=Math.trunc(score/categoryUnit)
  const fit=postflopStrength(board,a,b,score)
  const field=models.length
  const valueFloor=field===1?0.54:Math.max(0.31,1/(field+1)+0.15)
  if(equity>=valueFloor+preset.callMargin*0.6&&fit>=0.35)return true
  const hasDraw=view.street<3&&(category===0?fit>=0.28:category<=1&&fit>=0.51)
  const blocker=board.cards.some(card=>(card&3)===(a&3)&&(a>>2)===12||(card&3)===(b&3)&&(b>>2)===12)
  const probability=hasDraw?preset.drawFreq*0.42:blocker?preset.bluffFreq:preset.bluffFreq*0.45
  const facingRaise=view.price>0
  return random()<probability/field*(facingRaise?0.30:1)
}

export function budgetMove(view){
  return {action:view.legal.call?'fold':'check'}
}

export function weightedMove(view,preset,tendencies,random,deadline,report){
  if(performance.now()>=deadline){
    if(report)report.engine='budget'
    return budgetMove(view)
  }
  const hero=view.turn, board=view.board.map(cardId), [a,b]=view.hole[hero].map(cardId)
  const moves=candidates(view,view.street===0?preflopMoves(view,preset,a,b):null)
  if(moves.length===1)return moves[0]
  const known=new Set([...board,a,b]), unseen=runoutCards.filter(card=>!known.has(card))
  const models=opponentRanges(view,board,tendencies), current=analyzeBoard(board)
  const plans=actionPlans(view,models,moves)
  const scores=new Int32Array(view.ids.length), strengths=new Float32Array(models.length), rolls=new Float32Array(models.length)
  const exact=board.length===5&&models.length===1
  const samples=exact?unseen.length*(unseen.length-1)/2:models.length===1?112:72
  let total=0,won=0,indexA=0,indexB=1
  for(let i=0;i<samples;i++){
    if((i&7)===0&&performance.now()>=deadline)break
    const pool=exact?null:unseen.slice()
    const hands=exact?[[unseen[indexA],unseen[indexB]]]:models.map(model=>sampleHand(pool,model,random))
    const runout=board.length===5?board:board.slice()
    while(runout.length<5)runout.push(take(pool,Math.floor(random()*pool.length)))
    scores[hero]=evaluateFast(runout,a,b)
    models.forEach((model,j)=>{
      const [x,y]=hands[j]
      scores[model.seat]=evaluateFast(runout,x,y)
      strengths[j]=board.length?postflopStrength(current,x,y,board.length===5?scores[model.seat]:undefined):preflopStrength(x,y)
      rolls[j]=exact?0:random()
    })
    const weight=exact?rangeWeight(models[0],...hands[0]):1
    let ties=1
    for(const {seat} of models){
      if(scores[seat]>scores[hero]){ties=0;break}
      if(scores[seat]===scores[hero])ties++
    }
    if(ties)won+=weight/ties
    for(const plan of plans){
      if(exact&&plan.possible?.[0]){
        const rate=callProbability(strengths[0],models[0],plan.possible[0],plan.pot,plan.street,plan.spr)
        rolls[0]=0
        const called=scoreAction(plan,view,models,strengths,scores,rolls)
        rolls[0]=1
        const folded=scoreAction(plan,view,models,strengths,scores,rolls)
        plan.total+=weight*(rate*called+(1-rate)*folded)
      }else plan.total+=weight*scoreAction(plan,view,models,strengths,scores,rolls)
    }
    total+=weight
    if(exact&&++indexB===unseen.length)indexB=++indexA+1
  }
  if(!total){
    if(report)report.engine='budget'
    return budgetMove(view)
  }
  const allowRaise=view.street===0||postflopRaise(view,preset,models,current,a,b,won/total,random)
  return choose(plans,view,preset,total,random,allowRaise)
}
