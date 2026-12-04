const limit=240
const minimumHands=24
const minimumOpportunities=18
const key=(size,watch)=>(watch?'watch-':'table-')+size

export function preflopObservations(events) {
  const entered=new Set(), faced=new Map()
  let raiser=null
  for(const {street,seat,action} of events) {
    if(street!==0)break
    if(!['fold','call','raise','check'].includes(action))continue
    if(action==='call'||action==='raise')entered.add(seat)
    if(raiser!==null&&raiser!==seat&&!faced.has(seat))faced.set(seat,action==='fold')
    if(action==='raise')raiser=seat
  }
  return {entered,faced}
}

export function observeHand(state,game) {
  if(!game.adaptive)return
  const format=key(game.ids.length,game.watch)
  const rooms=state.memory??={}
  const records=rooms[format]??={}
  const {entered,faced}=preflopObservations(game.events)
  game.ids.forEach((id,seat)=>{
    const r=records[id]??={hands:0,entered:0,faced:0,folded:0}
    if(r.hands>=limit) {
      r.hands=Math.floor(r.hands/2)
      r.entered=Math.floor(r.entered/2)
    }
    r.hands++
    r.entered+=Number(entered.has(seat))
    if(!faced.has(seat))return
    if(r.faced>=limit) {
      r.faced=Math.floor(r.faced/2)
      r.folded=Math.floor(r.folded/2)
    }
    r.faced++
    r.folded+=Number(faced.get(seat))
  })
}

export function opponentTendency(hands,entered,faced,folded) {
  if(hands<minimumHands)return undefined
  const result={hands,vpip:entered/hands}
  if(faced>=minimumOpportunities){
    result.opportunities=faced
    result.foldToRaise=folded/faced
  }
  return result
}

export function rememberedOpponents(state,size,watch) {
  const records=state.memory?.[key(size,watch)]||{}
  const results=Object.entries(records).map(([id,r])=>[id,opponentTendency(r.hands,r.entered,r.faced,r.folded)])
  return Object.fromEntries(results.filter(([,result])=>result))
}
