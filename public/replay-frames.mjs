const revealCounts=[0,3,4,5]
const debits=new Set(['sb','bb','call','raise'])
const credits=new Set(['award','refund'])

export function replayFrames(game) {
  const stacks=[...game.initial], bets=stacks.map(()=>0), folded=stacks.map(()=>false)
  let board=[], pot=0, street=0
  const frames=[]
  function capture(kind,event=null) {
    const hole=game.hideHoleUntilShowdown&&kind!=='result'?stacks.map(()=>[]):game.hole
    frames.push({kind,event,hole,board:[...board],stacks:[...stacks],bets:[...bets],folded:[...folded],pot,street})
  }
  capture('deal')
  for(const event of game.events) {
    while(street<event.street) {
      street++
      board=game.board.slice(0,revealCounts[street])
      bets.fill(0)
      capture('street')
    }
    if(debits.has(event.action)) {
      stacks[event.seat]-=event.amount
      bets[event.seat]+=event.amount
      pot+=event.amount
    } else if(credits.has(event.action)) {
      stacks[event.seat]+=event.amount
      pot-=event.amount
    } else if(event.action==='fold') {
      folded[event.seat]=true
    }
    capture('action',event)
  }
  bets.fill(0)
  capture('result')
  return frames
}
