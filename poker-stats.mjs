import { preflopObservations } from './memory.mjs'

// A hand is worth archiving when some seat's net swing reaches `bbThreshold` big blinds
// (shared between lobby and private tables, configurable in the chip rules).
export function archiveWorthy(game, bbThreshold=100) {
  const {initial, bb, events}=game
  if(!bb||!initial)return false
  const changes=initial.map(()=>0)
  for(const {seat, action, amount} of events){
    if(['sb','bb','call','raise'].includes(action))changes[seat]-=amount
    if(action==='award'||action==='refund')changes[seat]+=amount
  }
  const limit=(Number.isSafeInteger(bbThreshold)&&bbThreshold>0?bbThreshold:100)*bb
  return changes.some(delta=>Math.abs(delta)>=limit)
}

export function handStats(g,seat){
  const events=g.events.filter(event=>event.seat===seat)
  const preflop=events.filter(event=>event.street===0)
  const flop=g.board.length>=3&&!preflop.some(event=>event.action==='fold')
  const showdown=Boolean(g.result.showdown&&!g.fold[seat])
  const postflop=events.filter(event=>event.street>0)
  const aggression=postflop.filter(event=>event.action==='raise').length
  const faced=preflopObservations(g.events).faced.get(seat)
  return {
    hands:1,
    vpip:Number(preflop.some(event=>['call','raise'].includes(event.action))),
    pfr:Number(preflop.some(event=>event.action==='raise')),
    facedRaise:Number(faced!==undefined),
    foldedToRaise:Number(faced===true),
    flops:Number(flop),showdowns:Number(showdown),
    showdownWins:Number(showdown&&events.some(event=>event.action==='award')),
    aggression,
    aggressionActions:aggression+postflop.filter(event=>['call','fold'].includes(event.action)).length,
    netBB:(g.stacks[seat]-g.initial[seat])/g.bb,
  }
}
