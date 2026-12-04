import { Worker } from 'node:worker_threads'

const actions=['','fold','check','call','raise','all_in']
const streets=['preflop','flop','turn','river']
let worker
let readiness

export function warmMetacap() {
  if(worker)return
  readiness=new Int32Array(new SharedArrayBuffer(4))
  worker=new Worker(new URL('./worker.mjs',import.meta.url),{workerData:{readiness}})
  worker.on('error',error=>console.error('Metacap:',error.message))
  worker.on('exit',()=>{worker=undefined})
  worker.unref()
}

export function metacapState(view,context) {
  const {turn,ids,initial,stacks,fold,bets,street,price,pot,bb,legal}=view
  const units=amount=>Math.round(amount*100/bb)
  const remaining=initial.slice()
  const actionLog=view.events.map(event=>{
    const {seat,to,amount}=event
    let {action}=event
    remaining[seat]-=amount
    if(action==='sb')action='small_blind'
    if(action==='bb')action='big_blind'
    if(action==='raise'&&remaining[seat]===0)action='all_in'
    return {seat,action,amount:units(action==='raise'||action==='all_in'?to:amount)}
  })
  const players=ids.map((id,seat)=>({
    seat,bot_id:String(context?.players?.[seat]??id),stack:units(stacks[seat]),
    state:fold[seat]?'folded':stacks[seat]===0?'all_in':'active',
    is_folded:fold[seat],is_all_in:!fold[seat]&&stacks[seat]===0,bet_this_street:units(bets[seat]),
  }))
  return {type:'action_request',hand_id:String(view.hand),street:streets[street],seat_to_act:turn,
    pot:units(pot),community_cards:view.board,current_bet:units(price),
    min_raise_to:legal.actions.includes('raise')?units(legal.min):0,
    amount_owed:units(Math.max(0,price-bets[turn])),can_check:legal.actions.includes('check'),
    your_cards:view.hole[turn],your_stack:units(stacks[turn]),your_bet_this_street:units(bets[turn]),
    players,action_log:actionLog}
}

export function metacapMove(view,deadline,context) {
  if(performance.now()>=deadline)return
  warmMetacap()
  if(Atomics.load(readiness,0)!==1)return
  const state=metacapState(view,context)
  const timeout=Math.min(55,deadline-performance.now())
  if(timeout<=0)return
  const shared=new SharedArrayBuffer(16), flags=new Int32Array(shared,0,2)
  const request={state,context:(context?.table??'private')+':'+view.ids[view.turn],
    remember:view.adaptive===true}
  worker.postMessage({request,shared})
  if(Atomics.wait(flags,0,0,timeout)==='timed-out'){
    Atomics.compareExchange(flags,0,0,-1)
    return
  }
  const action=actions[Atomics.load(flags,1)], legal=view.legal
  if(action==='all_in'||action==='raise'){
    if(!legal.actions.includes('raise'))return
    const amount=new DataView(shared).getFloat64(8,true)
    if(action==='all_in')return {action:'raise',to:legal.max}
    if(!Number.isFinite(amount))return
    const to=Math.round(amount*view.bb/(100*legal.step))*legal.step
    return {action:'raise',to:Math.min(legal.max,Math.max(legal.min,to))}
  }
  if(legal.actions.includes(action))return {action}
}
