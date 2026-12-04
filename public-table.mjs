import { db, atomic, defaults, digest, BUY_IN, HISTORY_LIMIT, lobbyTurnSeconds, lobbyBotDelay, lobbyBotFunds, settleLobbyBots, refillLobbyBot, resetLobbyBotFunds, beginLobbyStackPeriod, recordLobbyStack, lobbyStackProfit, recordStats, playerStats, botStyles, strategyMemoryEnabled } from './storage.mjs'
import { deal, legal, valid, play, visible, profiles } from './poker.mjs'
import { timedLocalMove, handStrategies, strategyEngine } from './bot-strategies.mjs'
import { opponentTendency } from './memory.mjs'
import { claimLobbyPlayer, firstLobbyBrowser, lobbyDevice, lobbyPlayer, migrateLobbyPlayer, playerTag, settleLobbyPlayer } from './lobby-players.mjs'

// One durable public table, independent of private rooms. No spectator rows.
const BASE=['bear','owl','eagle','turtle','fox','shark']
const HUMAN=Array.from({length:6},(_,i)=>'human'+(i+1))
const settings={...defaults,seats:6,watch:false,provider:'local'}
const publicProfiles={...profiles,...Object.fromEntries(HUMAN.map((id,i)=>[id,{icon:'👤'+(i+1),name:'玩家 '+(i+1),style:'公共桌玩家'}]))}
const lease=5*60*1000
const missedHandLimit=10
const seatCheckTime=30_000
const robotBuyInProfitTarget=10_000
let pausedRemaining=null
const initial=()=>({fundsVersion:1,hand:0,game:null,owners:Array(6).fill(null),active:Array(6).fill(null),slots:[...BASE],due:Date.now()})
db.exec('CREATE TABLE IF NOT EXISTS public_table(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,state TEXT NOT NULL)')
db.exec('CREATE TABLE IF NOT EXISTS public_hand_logs(hand INTEGER PRIMARY KEY,events TEXT NOT NULL,participants TEXT NOT NULL)')
db.exec(`CREATE TABLE IF NOT EXISTS public_replays(id INTEGER PRIMARY KEY AUTOINCREMENT,session INTEGER NOT NULL,
  hand INTEGER NOT NULL,events TEXT NOT NULL,participants TEXT NOT NULL,game TEXT,UNIQUE(session,hand))`)
db.prepare('INSERT OR IGNORE INTO public_table VALUES(1,0,?)').run(JSON.stringify(initial()))
// The uploaded original has no public table; discard only pre-release public states lacking shared accounting.
const previous=JSON.parse(db.prepare('SELECT state FROM public_table WHERE id=1').get().state)
if(!previous.fundsVersion)db.prepare('UPDATE public_table SET version=version+1,state=? WHERE id=1').run(JSON.stringify(initial()))
function read(){const row=db.prepare('SELECT version,state FROM public_table WHERE id=1').get();return {version:row.version,s:JSON.parse(row.state)}}
function write(row,increment=true){if(increment)row.version++;db.prepare('UPDATE public_table SET version=?,state=? WHERE id=1').run(row.version,JSON.stringify(row.s));return row}
const gameSession=s=>s.game?.session??s.session??0
const resetStatus=s=>({session:s.session??0,pending:Boolean(s.robotResetPending)})
function applyRobotReset(s){
  if(s.game)s.game.session=gameSession(s)
  resetLobbyBotFunds()
  s.session=(s.session??0)+1
  s.hand=0
  delete s.robotResetPending
}
export function lobbyRobotResetStatus(){return resetStatus(read().s)}
export function requestLobbyRobotReset(session){
  if(!Number.isSafeInteger(session)||session<0)throw Error('大厅重置请求无效')
  return atomic(()=>{
    const row=read(),s=row.s
    if(session!==(s.session??0)||s.robotResetPending||(s.hand===0&&s.game?.result))return resetStatus(s)
    if(s.game&&!s.game.result)s.robotResetPending=true
    else applyRobotReset(s)
    write(row)
    return resetStatus(s)
  })
}
const handParticipants=(s,ids)=>ids.map(id=>human(id)?s.active[HUMAN.indexOf(id)]?.key??null:id)
function recordHand(s){
  const g=visible(s.game,-1,true)
  const participants=handParticipants(s,g.ids)
  const {hand,ids,initial,bb,sb,button,board,hole,result,events}=g
  const replay={hand,ids,initial,bb,sb,button,board,hole,result,events,hideHoleUntilShowdown:true}
  db.prepare(`INSERT INTO public_replays(session,hand,events,participants,game) VALUES(?,?,?,?,?)
    ON CONFLICT(session,hand) DO UPDATE SET game=coalesce(public_replays.game,excluded.game)`)
    .run(gameSession(s),hand,JSON.stringify(events),JSON.stringify(participants),JSON.stringify(replay))
  db.prepare('DELETE FROM public_replays WHERE id NOT IN (SELECT id FROM public_replays ORDER BY id DESC LIMIT ?)')
    .run(HISTORY_LIMIT+1)
}
const human=id=>HUMAN.includes(id)
function restoreStackCurves(s){
  if(!db.prepare("INSERT OR IGNORE INTO app_meta VALUES('lobby-stack-curves-v1','1')").run().changes)return
  let previous=null
  for(const row of db.prepare('SELECT game,participants FROM public_replays WHERE session=? AND game IS NOT NULL ORDER BY hand').iterate(s.session??0)){
    const game=JSON.parse(row.game), participants=JSON.parse(row.participants)
    recoverStartingStacks(game,participants)
    const stacks=[...game.initial]
    for(const event of game.events){
      if(['sb','bb','call','raise'].includes(event.action))stacks[event.seat]-=event.amount
      if(event.action==='award'||event.action==='refund')stacks[event.seat]+=event.amount
    }
    game.ids.forEach((id,i)=>{if(!human(id))recordLobbyStack(id,stacks[i])})
    previous={hand:game.hand,participants,stacks:new Map(game.ids.map((id,i)=>[id,stacks[i]]))}
  }
  if(s.game&&!s.game.result&&gameSession(s)===(s.session??0))
    recoverStartingStacks(s.game,handParticipants(s,s.game.ids))

  function recoverStartingStacks(game,participants){
    const linked=previous&&previous.hand+1===game.hand
    const entered=linked&&participants.some(id=>typeof id==='number'&&!previous.participants.includes(id))
    game.ids.forEach((id,i)=>{
      if(human(id))return
      const chips=game.initial[i]
      if(linked&&!entered&&previous.stacks.get(id)===chips)return
      const opening=!linked&&game.hand>1?BUY_IN:chips
      beginLobbyStackPeriod(id,opening)
      if(chips!==opening)recordLobbyStack(id,chips)
    })
  }
}
atomic(()=>{
  const row=read()
  if(!row.s.playerAccounts){
    for(const list of [row.s.active,row.s.owners])for(const entry of list)if(entry){
      const player=migrateLobbyPlayer(entry.key,entry.name||'玩家')
      entry.key=player
      entry.name=lobbyPlayer(player).nickname
    }
    row.s.playerAccounts=true
  }
  for(const player of [...row.s.owners,...row.s.active])if(player&&!player.browser)
    player.browser=firstLobbyBrowser(player.key)??null
  if(row.s.stopped){delete row.s.stopped;row.s.due=Date.now()}
  db.prepare(`INSERT OR IGNORE INTO public_replays(session,hand,events,participants)
    SELECT ?,hand,events,participants FROM public_hand_logs ORDER BY hand`).run(row.s.session??0)
  db.exec('DELETE FROM public_hand_logs')
  if(row.s.game?.result){
    recordHand(row.s)
    if(row.s.robotResetPending)applyRobotReset(row.s)
    if(!row.s.settledAt)row.s.due=nextDue(row.s,Date.now())
    else row.s.due=Math.min(row.s.due,row.s.settledAt+settlementDelay(row.s.game))
  }
  restoreStackCurves(row.s)
  const now=Date.now()
  if(row.s.game&&!row.s.game.result&&human(row.s.game.ids[row.s.game.turn])&&
    (row.s.due<=now||row.s.readyAt>now))row.s.due=now+lobbyTurnSeconds()*1000
  delete row.s.readyAt
  write(row)
})
const hash=key=>key?digest(key):null
function nickname(value){
  if(value===undefined)return undefined
  if(typeof value!=='string')throw Error('昵称格式无效')
  const name=value.trim().normalize('NFC')
  if([...name].length>12||/[\p{C}]/u.test(name))throw Error('昵称最多 12 个字符，不允许控制字符')
  if(!name)throw Error('请输入昵称')
  return name
}
const identity=o=>({name:o.name||'玩家',tag:playerTag(o.key)})
const occupant=(key,browser,seen)=>({key,browser,seen,name:lobbyPlayer(key).nickname,missedHands:0})
const seatOf=(arr,key,browser)=>key?arr.findIndex(o=>o?.key===key&&(browser===undefined||o.browser===browser)):-1
const activeSeat=(s,key,browser)=>key?s.active.findIndex(o=>o?.key===key&&o.browser===browser&&!o.released):-1
const pendingSeatCheck=s=>s.owners.some(owner=>owner?.checkUntil)
function keepingSeat(s,i){
  const active=s.active[i],owner=s.owners[i]
  return Boolean(active&&owner&&!active.released&&active.key===owner.key&&active.browser===owner.browser)
}
function humanWait(s){return Boolean(s.game?.result&&s.active.some((_,i)=>keepingSeat(s,i)))}
function settlementDelay(game){
  if(!game.ids.some(human))return 3_000
  return game.result.showdown?6_000:2_000
}
function nextDue(s,now){
  const g=s.game
  s.settledAt=g?.result?now:null
  if(g.result)return now+settlementDelay(g)
  if(human(g.ids[g.turn]))return now+lobbyTurnSeconds()*1000
  const hasHuman=s.active.some(player=>player&&!player.released)
  return now+(hasHuman?Math.round(lobbyBotDelay()*1000):1_000)
}
function nextLobbySeat(s,funds=lobbyBotFunds()){
  const free=s.slots.flatMap((_,i)=>!s.owners[i]&&(!s.active[i]||s.active[i].released)?[i]:[])
  const robots=free.filter(i=>BASE.includes(s.slots[i]))
  if(!robots.length)return free[0]
  return robots.reduce((seat,i)=>funds[s.slots[i]].balance<funds[s.slots[seat]].balance?i:seat)
}
function bankrollOrder(slots,funds){
  return slots.filter(id=>Object.hasOwn(funds,id)).sort((a,b)=>funds[b].balance-funds[a].balance)
}
function clockwiseRobotSeats(slots,ranked){
  if(ranked.length!==BASE.length)return null
  const bottom=slots.indexOf(ranked.at(-1))
  const seats=slots.map((_,i)=>slots[(bottom+i)%slots.length])
  const leader=seats.indexOf(ranked[0])
  seats[leader]=seats[3]
  seats[3]=ranked[0]
  return seats
}
function resetRobotDealer(s,seats){
  return !s.game?.clockwiseLobby||gameSession(s)!==(s.session??0)||seats.some((id,i)=>id!==s.game.ids[i])
}
function settle(s,now){
  const g=s.game
  settleLobbyBots(g)
  for(const [i,id] of g.ids.entries())if(human(id)){
    const slot=HUMAN.indexOf(id),player=s.active[slot].key
    settleLobbyPlayer(player,g.stacks[i]-g.initial[i])
    recordStats('lobby-human',0,player,g,i)
    if(keepingSeat(s,slot)){
      const owner=s.owners[slot]
      const actions=g.events.filter(event=>event.seat===i)
      if(actions.some(event=>event.source==='human'))owner.missedHands=0
      else if(actions.some(event=>event.action==='fold'&&event.source==='timeout')){
        owner.missedHands=(owner.missedHands??0)+1
        if(owner.missedHands>=missedHandLimit)owner.checkUntil=now+seatCheckTime
      }
    }
  }
  recordHand(s)
  if(s.robotResetPending)applyRobotReset(s)
}
function start(s,now){
  s.owners=s.owners.map((o,i)=>o&&(keepingSeat(s,i)||now-o.seen<lease)?o:null)
  const old=s.game, oldSlots=s.slots, oldOwners=s.active
  s.active=s.owners.map(o=>o?{key:o.key,browser:o.browser,name:o.name||'玩家'}:null)
  const resetStacks=s.active.some(player=>player&&!oldOwners.some(owner=>owner?.key===player.key&&!owner.released))
  const robotProfitReached=old?.result&&!s.active.some(Boolean)&&old.ids.every(id=>!human(id))&&
    old.ids.some((id,i)=>old.stacks[i]>=robotBuyInProfitTarget&&lobbyStackProfit(id,old.stacks[i])>=robotBuyInProfitTarget)
  const resetRobotStacks=gameSession(s)!==(s.session??0)||robotProfitReached
  const pool=lobbyBotFunds()
  s.slots=BASE.map((base,slot)=>s.active[slot]?HUMAN[slot]:base)
  const pure=!s.active.some(Boolean)
  const beforeRefill=pure&&s.slots.some(id=>pool[id].balance===0)?
    clockwiseRobotSeats(s.slots,bankrollOrder(s.slots,pool)):null
  const stacksBySlot=s.slots.map((id,slot)=>{
    const isHuman=human(id)
    const priorBalance=isHuman?lobbyPlayer(s.active[slot].key).balance:pool[id].balance
    const balance=!isHuman&&priorBalance===0?refillLobbyBot(id):priorBalance
    if(!isHuman)pool[id].balance=balance
    const i=old?.ids.indexOf(id)??-1
    const same=i>=0&&(!isHuman||oldOwners[slot]?.key===s.active[slot]?.key)
    const freshStack=resetStacks||(resetRobotStacks&&!isHuman)||priorBalance===0
    const carry=!freshStack&&same&&old.stacks[i]>0
    const chips=Math.min(carry?old.stacks[i]:BUY_IN,balance)
    if(!isHuman&&(!carry||chips!==old.stacks[i]))beginLobbyStackPeriod(id,chips)
    return chips
  })
  const ids=pure?clockwiseRobotSeats(s.slots,bankrollOrder(s.slots,pool)):s.slots
  const stacks=pure?ids.map(id=>stacksBySlot[s.slots.indexOf(id)]):stacksBySlot
  const lastSlot=old?oldSlots.indexOf(old.ids[old.button]):-1
  const button=pure?
    (resetRobotDealer(s,ids)||(beforeRefill&&resetRobotDealer(s,beforeRefill))?0:(old.button+1)%ids.length):
    (lastSlot+1)%ids.length
  s.game=deal({...settings,ids,stacks,button,hand:++s.hand})
  if(pure)s.game.clockwiseLobby=true
  s.game.session=s.session??0
  s.game.strategyEngine=strategyEngine
  s.game.adaptive=strategyMemoryEnabled()
  s.game.strategies=handStrategies(ids,botStyles(),s.game.adaptive)
  if(s.game.adaptive){
    s.game.tendencies=Object.fromEntries(ids.flatMap((id,slot)=>{
      const stats=human(id)?playerStats('lobby-human',0,s.active[slot].key):playerStats('lobby-bot',0,id)
      if(!stats)return []
      const tendency=opponentTendency(stats.hands,stats.vpip,stats.facedRaise,stats.foldedToRaise)
      return tendency?[[id,tendency]]:[]
    }))
  }
  if(s.game.result)settle(s,now)
  s.due=nextDue(s,now)
}
function snapshot(row,key,browser){
  const s=row.s,active=activeSeat(s,key,browser),reserved=seatOf(s.owners,key,browser)
  const observer=active<0?-1:s.game?.ids.indexOf(HUMAN[active])??-1
  const roster={...publicProfiles}
  for(let i=0;i<6;i++)if(s.active[i]){
    const p=identity(s.active[i]);roster[HUMAN[i]]={icon:'👤',name:p.name,tag:p.tag,style:'公共桌真人'}
  }
  const member=key?lobbyPlayer(key):null,funds=lobbyBotFunds(),available=nextLobbySeat(s,funds)
  const ranked=bankrollOrder(s.slots,funds),robotSeats=clockwiseRobotSeats(s.slots,ranked)
  const bankrollLeader=ranked[0]??null,bankrollLast=ranked.at(-1)??null
  const paused=pausedRemaining!==null,now=Date.now(),waiting=humanWait(s),checking=pendingSeatCheck(s)
  const replayId=s.game?.result?db.prepare('SELECT id FROM public_replays WHERE session=? AND hand=?').get(gameSession(s),s.game.hand)?.id:null
  const game=visible(s.game,observer,true)
  if(game)delete game.tendencies
  const nextRobotDealer=game?.result&&robotSeats&&resetRobotDealer(s,robotSeats)&&
    !s.owners.some(owner=>owner&&now-owner.seen<lease)&&robotSeats.every(id=>funds[id].balance>0)?robotSeats[0]:null
  return {mode:'public',tableNumber:1,session:s.session??0,hand:s.hand,revision:row.version,
    settings:{...settings,adaptive:strategyMemoryEnabled()},profiles:roster,players:{},running:!paused,paused,canPause:active>=0,notice:'',
    bankrollLeader,bankrollLast,robotSeats,nextRobotDealer,
    canNext:!paused&&!checking&&waiting&&active>=0&&keepingSeat(s,active),waiting,replayId,seatChecksPending:checking,
    seatCheck:reserved>=0&&s.owners[reserved].checkUntil?{deadline:s.owners[reserved].checkUntil}:null,
    viewerIdentity:member?identity({key,name:member.nickname}):null,
    game,publicSlots:s.slots.map((id,i)=>({id,available:i===available,pending:!!s.owners[i]&&s.owners[i].key!==s.active[i]?.key,
      leaving:!!s.active[i]&&!keepingSeat(s,i),
      pendingIdentity:s.owners[i]&&s.owners[i].key!==s.active[i]?.key?identity(s.owners[i]):null})),
    viewerSlot:active>=0?active:reserved,joined:active>=0,reserved:reserved>=0,deadline:paused?null:s.due,serverNow:Date.now()}
}
export function publicHistory(){
  const s=read().s
  return db.prepare('SELECT id,session,hand FROM public_replays WHERE session<>? OR hand<>? ORDER BY id DESC LIMIT ?')
    .all(gameSession(s),s.game?.hand??0,HISTORY_LIMIT)
}
export function publicReplay(id){
  const s=read().s
  const row=id===null?(s.game?.result&&db.prepare('SELECT * FROM public_replays WHERE session=? AND hand=?').get(gameSession(s),s.game.hand)):
    db.prepare('SELECT * FROM public_replays WHERE id=?').get(id)
  if(!row)return null
  const labels=JSON.parse(row.participants).map(player=>typeof player==='string'?profiles[player].icon:player===null?'玩家':lobbyPlayer(player)?.nickname??'玩家')
  const game=row.game?JSON.parse(row.game):{hand:row.hand,legacy:true,events:JSON.parse(row.events)}
  return {game,labels,session:row.session}
}
export function lobbyPlayerStatus(){
  const {active,owners}=read().s,status=new Map()
  for(const player of owners)if(player)status.set(player.key,player.checkUntil?'待确认留席':'已预约')
  for(const player of active)if(player&&!player.released&&status.get(player.key)!=='待确认留席')
    status.set(player.key,status.has(player.key)?'已落座':'本手后下桌')
  return status
}
function leaveSeat(s,i,confirmed=false){
  if(confirmed&&keepingSeat(s,i))s.active[i].released=true
  s.owners[i]=null
}
function expireSeatChecks(s,now){
  let expired=false
  for(const [i,owner] of s.owners.entries())if(owner?.checkUntil&&now>=owner.checkUntil){
    leaveSeat(s,i,true)
    expired=true
  }
  return expired
}
export function publicGet(secret){
  return atomic(()=>{
    const row=read(),browser=hash(secret),key=lobbyDevice(browser),i=seatOf(row.s.owners,key,browser),now=Date.now()
    if(i>=0&&now-row.s.owners[i].seen>=15000){row.s.owners[i].seen=now;write(row,false)}
    return snapshot(row,key,browser)
  })
}
function pausePublic(secret,paused){
  const change=atomic(()=>{
    const row=read(),browser=hash(secret),key=lobbyDevice(browser),now=Date.now()
    if(activeSeat(row.s,key,browser)<0)throw Object.assign(Error('请先落座'),{status:403})
    if(typeof paused!=='boolean')throw Error('暂停状态无效')
    if(paused===(pausedRemaining!==null))return {row,key,browser,remaining:pausedRemaining}
    if(!paused){
      const due=now+pausedRemaining
      if(row.s.game?.result)row.s.settledAt+=due-row.s.due
      row.s.due=due
    }
    write(row)
    return {row,key,browser,remaining:paused?Math.max(0,row.s.due-now):null}
  })
  pausedRemaining=change.remaining
  return snapshot(change.row,change.key,change.browser)
}
export function publicAction(secret,input){
  if(input.action==='pause')return pausePublic(secret,input.paused)
  return atomic(()=>{
  const row=read(),s=row.s,browser=hash(secret),now=Date.now()
  if(!browser)throw Error('请刷新大厅')
  let key=lobbyDevice(browser)
  if(input.action==='join'||input.action==='nickname'){
    const name=nickname(input.name)
    if(name!==undefined){
      const prior=key
      key=claimLobbyPlayer(browser,name)
      const oldSeat=seatOf(s.owners,prior,browser)
      if(prior!==key&&oldSeat>=0)s.owners[oldSeat]=null
    }
    if(input.action==='join'&&key){
      const otherBrowser=player=>player?.key===key&&player.browser!==browser
      if(s.owners.some(otherBrowser)||s.active.some(player=>!player?.released&&otherBrowser(player)))
        throw Object.assign(Error('这个昵称已在牌桌上或已预约，请等当前玩家下桌'),{status:409})
    }
  }
  const active=activeSeat(s,key,browser),reserved=seatOf(s.owners,key,browser)
  if(input.action==='nickname'){
    if(!key)throw Error('请输入昵称')
  }else if(input.action==='join'){
    if(reserved>=0){s.owners[reserved].seen=now;return snapshot(write(row),key,browser)}
    if(active>=0){if(s.owners[active])throw Error('该席位已被预约');s.owners[active]=occupant(key,browser,now)}
    else{
      if(!key)throw Error('请先输入昵称')
      const i=nextLobbySeat(s)
      if(i===undefined)throw Error('公共桌已满')
      s.owners[i]=occupant(key,browser,now)
    }
  }else if(input.action==='seat-check'){
    if(typeof input.keep!=='boolean'||!Number.isSafeInteger(input.deadline))throw Error('留席确认无效')
    const expired=expireSeatChecks(s,now)
    const owner=s.owners[reserved]
    if(!owner?.checkUntil||owner.checkUntil!==input.deadline)return snapshot(expired?write(row):row,key,browser)
    if(input.keep){
      delete owner.checkUntil
      owner.missedHands=0
      owner.seen=now
    }else leaveSeat(s,reserved,true)
  }else if(input.action==='leave'){
    if(reserved>=0)leaveSeat(s,reserved)
    else return snapshot(row,key,browser)
  }else{
    const g=s.game
    if(input.action==='start'){
      // An automatic deal or another player may already have opened the requested hand.
      const outdated=input.afterHand===undefined?input.revision!==row.version:
        input.afterHand!==g?.hand||input.afterSession!==gameSession(s)
      if(outdated)return snapshot(row,key,browser)
      if(!g?.result||active<0||!keepingSeat(s,active))throw Object.assign(Error('只有已上桌的真人可开启下一手'),{status:403})
      if(pausedRemaining!==null||pendingSeatCheck(s))return snapshot(row,key,browser)
      s.owners[active].seen=now
      start(s,now)
    }else{
      if(pausedRemaining!==null)throw Error('大厅牌局已暂停')
      if(input.revision!==row.version)throw Object.assign(Error('牌局已更新，请重试'),{status:409})
      if(!g||g.result||active<0||g.ids[g.turn]!==HUMAN[active]||now>=s.due||!valid(legal(g),input))throw Error('当前动作不可用或已超时')
      play(g,input,'human');if(g.result)settle(s,now);s.due=nextDue(s,now)
      if(reserved>=0)s.owners[reserved].seen=now
    }
  }
  return snapshot(write(row),key,browser)
  })
}
export function publicTick(now=Date.now()){
  return atomic(()=>{
    const row=read(),s=row.s
    const expired=expireSeatChecks(s,now)
    if(pausedRemaining!==null||pendingSeatCheck(s)||s.due>now){
      if(expired)write(row)
      return
    }
    if(!s.game||s.game.result)start(s,now)
    else{
      const g=s.game,id=g.ids[g.turn]
      if(human(id))play(g,{action:'fold'},'timeout')
      else play(g,timedLocalMove(g,visible(g,g.turn),Math.random,
        {table:'lobby:'+gameSession(s),players:handParticipants(s,g.ids)}),'local')
      if(g.result)settle(s,now)
      s.due=nextDue(s,now)
    }
    write(row)
  })
}
export function removePublicPlayer(id){
  const row=read(),s=row.s,active=seatOf(s.active,id),reserved=seatOf(s.owners,id)
  if(active>=0&&s.game&&!s.game.result)throw Error('该玩家正在对局，请先离座并等本手结束')
  if(reserved>=0)s.owners[reserved]=null
  if(active>=0){s.active[active]=null;s.slots[active]=null}
  const records=db.prepare('SELECT id,participants FROM public_replays').all()
  for(const record of records){
    const players=JSON.parse(record.participants)
    if(players.includes(id))db.prepare('UPDATE public_replays SET participants=? WHERE id=?')
      .run(JSON.stringify(players.map(player=>player===id?null:player)),record.id)
  }
  write(row)
}
