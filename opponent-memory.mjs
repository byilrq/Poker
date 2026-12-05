import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { opponentTendency, preflopObservations } from './memory.mjs'

const actions={fold:'folds',check:'checks',call:'calls',raise:'raises',all_in:'allins'}
const streets=['preflop','flop','turn','river']

// Use server-provided streets and exact chip movements, including short all-in calls.
function summaries(game, limit=Infinity) {
  const samples=game.ids.map(()=>({hands:1}))
  const stacks=game.initial.slice(), bets=stacks.map(()=>0)
  let street=0, price=0, pot=0, cursor=0
  for(const event of game.events) {
    let {seat,action,amount}=event
    if(action==='award'||action==='refund')continue
    if(event.street!==street){street=event.street;bets.fill(0);price=0}
    if(action==='raise'&&amount===stacks[seat])action='all_in'
    const stats=samples[seat]
    const add=(key,amount=1)=>{stats[key]=(stats[key]??0)+amount}
    if(Object.hasOwn(actions,action)){
      if(cursor++>=limit)break
      const aggressive=action==='raise'||action==='all_in'
      const called=aggressive||action==='call'
      add('actions')
      add(actions[action])
      if(street===0){
        add('vpip_opp');add('pfr_opp')
        stats.true_vpip_opp=1
        stats.true_pfr_opp=1
        if(called){add('vpip_yes');stats.true_vpip_yes=1}
        if(aggressive){add('pfr_yes');stats.true_pfr_yes=1}
      }else{
        add(streets[street]+'_actions')
        if(aggressive)add(streets[street]+'_aggr')
      }
      const owed=price-bets[seat]
      if(owed>0){
        add('faced_bet')
        if(action==='fold')add('fold_vs_bet')
        if(action==='call')add('call_vs_bet')
        if(aggressive)add('raise_vs_bet')
        const bucket=owed<=pot*.34?'cheap':owed<=pot*.75?'medium':'expensive'
        add(bucket+'_faced')
        if(called)add(bucket+'_called')
      }
    }
    stacks[seat]-=amount
    bets[seat]+=amount
    pot+=amount
    price=Math.max(price,bets[seat])
  }
  return samples
}

export function createOpponentMemory(db,folder) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_style_versions(
      player TEXT NOT NULL, epoch INTEGER NOT NULL, style TEXT NOT NULL, PRIMARY KEY(player,epoch));
    CREATE TABLE IF NOT EXISTS opponent_profiles(
      table_key TEXT NOT NULL, observer TEXT NOT NULL, player TEXT NOT NULL, epoch INTEGER NOT NULL,
      stats TEXT NOT NULL, last_session INTEGER, last_hand INTEGER,
      PRIMARY KEY(table_key,observer,player,epoch));
    CREATE TABLE IF NOT EXISTS opponent_profile_progress(
      table_key TEXT NOT NULL, observer TEXT NOT NULL, session INTEGER NOT NULL, hand INTEGER NOT NULL,
      PRIMARY KEY(table_key,observer));
    CREATE TABLE IF NOT EXISTS metacap_migration_cursors(
      table_key TEXT NOT NULL, observer TEXT NOT NULL, session INTEGER NOT NULL, hand INTEGER NOT NULL, actions INTEGER NOT NULL,
      PRIMARY KEY(table_key,observer,session,hand));
    CREATE TABLE IF NOT EXISTS metacap_decision_stats(
      day INTEGER NOT NULL, table_key TEXT NOT NULL, player TEXT NOT NULL, engine TEXT NOT NULL, reason TEXT NOT NULL,
      n INTEGER NOT NULL, total_ms REAL NOT NULL, max_ms REAL NOT NULL,
      PRIMARY KEY(day,table_key,player,engine,reason));
  `)
  if(!db.prepare('PRAGMA table_info(opponent_profiles)').all().some(col=>col.name==='last_table'))
    db.exec('ALTER TABLE opponent_profiles ADD COLUMN last_table TEXT')
  const versions=db.prepare('SELECT player,max(epoch) epoch FROM bot_style_versions GROUP BY player')
  const addVersion=db.prepare('INSERT OR IGNORE INTO bot_style_versions VALUES(?,?,?)')
  const advance=db.prepare(`INSERT INTO opponent_profile_progress VALUES(?,?,?,?)
    ON CONFLICT(table_key,observer) DO UPDATE SET session=excluded.session,hand=excluded.hand
    WHERE excluded.session>session OR (excluded.session=session AND excluded.hand>hand)`)
  const read=db.prepare('SELECT stats FROM opponent_profiles WHERE table_key=? AND observer=? AND player=? AND epoch=?')
  const write=db.prepare(`INSERT INTO opponent_profiles VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(table_key,observer,player,epoch) DO UPDATE SET stats=excluded.stats,
      last_session=excluded.last_session,last_hand=excluded.last_hand,last_table=excluded.last_table`)
  const cursor=db.prepare('SELECT actions FROM metacap_migration_cursors WHERE table_key=? AND observer=? AND session=? AND hand=?')
  const readStats=(...key)=>JSON.parse(read.get(...key)?.stats??'{}')
  const currentEpochs=()=>Object.fromEntries(versions.all().map(row=>[row.player,row.epoch]))

  function migrate(styles) {
    if(db.prepare("SELECT 1 FROM app_meta WHERE key='metacap-sqlite-v1'").get())return
    for(const [player,style] of Object.entries(styles))addVersion.run(player,0,style)
    const path=join(folder,'metacap-memory.json')
    if(existsSync(path)){
      let legacy
      try{legacy=JSON.parse(readFileSync(path,'utf8'))}
      catch(error){throw Error('无法导入旧 Metacap 画像文件',{cause:error})}
      const addCursor=db.prepare('INSERT OR REPLACE INTO metacap_migration_cursors VALUES(?,?,?,?,?)')
      for(const [context,[stats,applied]] of Object.entries(legacy)){
        const parts=context.split(':')
        const observer=parts.pop()
        const table=parts.join(':').replace(/^training:/,'private:')
        if(!/^lobby$|^private:\d+$/.test(table))continue
        const lobbyPlayers=table==='lobby'&&db.prepare("SELECT name FROM sqlite_master WHERE name='lobby_players'").get()
        const knownPlayer=player=>Object.hasOwn(styles,player)||player==='hero'||
          (lobbyPlayers&&/^\d+$/.test(player)&&db.prepare('SELECT 1 FROM lobby_players WHERE id=?').get(Number(player)))
        for(const [player,data] of Object.entries(stats)){
          if(player===observer||!knownPlayer(player))continue
          const [session,hand]=handKey(data._last_hand)
          const numeric=Object.fromEntries(Object.entries(data).filter(([,value])=>Number.isSafeInteger(value)&&value>=0))
          write.run(table,observer,player,0,JSON.stringify(numeric),session,hand,table)
        }
        // Only the newest checkpoint can overlap the first hand settled by this release.
        const latest=Object.entries(applied).at(-1)
        if(!latest)continue
        const [session,hand]=handKey(latest[0])
        if(hand!==null&&Number.isSafeInteger(latest[1]))addCursor.run(table,observer,session,hand,latest[1])
      }
    }
    db.exec("INSERT INTO app_meta VALUES('metacap-sqlite-v1','1')")
  }

  function handKey(value) {
    if(typeof value!=='string'||!/^\d+(?::\d+)?$/.test(value))return [null,null]
    const parts=value.split(':').map(Number)
    return parts.length===2?parts:[0,parts[0]]
  }

  function changeStyles(before,after) {
    const epochs=currentEpochs()
    for(const [player,style] of Object.entries(after)){
      if(before[player]!==style)addVersion.run(player,(epochs[player]??0)+1,style)
    }
  }

  function migrateShared(){
    if(db.prepare("SELECT 1 FROM app_meta WHERE key='shared-opponent-profiles-v1'").get())return
    const activeScopes=new Map(db.prepare('SELECT id,state FROM rooms WHERE archived=0').all().map(row=>['private:'+row.id,JSON.parse(row.state)]))
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='public_table'").get()){
      const saved=db.prepare('SELECT state FROM public_table WHERE id=1').get()
      if(saved)activeScopes.set('lobby',JSON.parse(saved.state))
    }

    // Each old observer watched the same table. Take one aggregate per table and player.
    const best=new Map()
    for(const row of db.prepare("SELECT * FROM opponent_profiles WHERE table_key<>'shared' ORDER BY observer").all()){
      if(row.player==='hero'||(row.table_key!=='lobby'&&!activeScopes.has(row.table_key)))continue
      const stats=JSON.parse(row.stats), key=JSON.stringify([row.table_key,row.player,row.epoch])
      if(!best.has(key)||(stats.hands??0)>(best.get(key).stats.hands??0))best.set(key,{...row,stats})
    }
    const combined=new Map()
    function profile(player,epoch) {
      const key=player+':'+epoch
      if(!combined.has(key))combined.set(key,{player,epoch,stats:{},session:null,hand:null,table:null})
      return combined.get(key)
    }
    function addStats(target,source){
      for(const [name,count] of Object.entries(source))target[name]=(target[name]??0)+count
    }
    for(const row of best.values()){
      const scope=activeScopes.get(row.table_key), game=scope?.game
      const cursorRow=game&&!game.result&&cursor.get(row.table_key,row.observer,game.session??scope.session??0,game.hand)
      if(cursorRow?.actions>0){
        const seat=game.ids.findIndex(id=>id===row.player||
          id==='hero'&&String(game.privatePlayer)===row.player||
          /^human[1-6]$/.test(id)&&String(scope.active?.[Number(id.slice(5))-1]?.key)===row.player)
        if(seat>=0){
          const partial=summaries(game,cursorRow.actions)[seat]
          for(const [name,count] of Object.entries(partial))row.stats[name]=Math.max(0,(row.stats[name]??0)-count)
        }
      }
      const info=profile(row.player,row.epoch)
      addStats(info.stats,row.stats)
      if(info.table===null||row.table_key==='lobby'){
        info.session=row.last_session
        info.hand=row.last_hand
        info.table=row.table_key
      }
    }
    const weighted=({hands,vpip,faced,folded})=>({weightedHands:hands,weightedVpip:vpip,weightedFaced:faced,weightedFolded:folded})
    for(const row of db.prepare('SELECT * FROM lobby_opponent_memory').all()){
      addStats(profile(row.player,row.epoch).stats,weighted(row))
    }
    for(const [table,state] of activeScopes){
      if(table==='lobby')continue
      for(const records of Object.values(state.memory??{})){
        for(const [id,stats] of Object.entries(records)){
          if(id==='hero')continue
          addStats(profile(id,stats.epoch??0).stats,weighted({...stats,vpip:stats.entered}))
        }
      }
    }
    for(const p of combined.values())write.run('shared','*',p.player,p.epoch,JSON.stringify(p.stats),p.session,p.hand,p.table)
    // Mark the latest settled old hand per source so a retry cannot add it again.
    for(const row of db.prepare(`SELECT table_key,session,hand FROM opponent_profile_progress
      WHERE observer='*'`).all()){
      advance.run(row.table_key,'shared',row.session,row.hand)
    }
    db.exec(`DELETE FROM opponent_profiles WHERE table_key<>'shared';
      DELETE FROM lobby_opponent_memory;
      DELETE FROM metacap_migration_cursors;
      UPDATE rooms SET state=json_set(json_remove(state,'$.memory'),
        '$.settings.watch',json('false'),'$.running',json('false'),'$.settings.seats',
        CASE WHEN json_extract(state,'$.settings.seats')<=2 THEN 2
             WHEN json_extract(state,'$.settings.seats')<=4 THEN 4 ELSE 6 END)
        WHERE archived=0;
      INSERT INTO app_meta VALUES('shared-opponent-profiles-v1','1')`)
  }

  function resetRobots(styles){
    const epochs=currentEpochs(), remove=db.prepare("DELETE FROM opponent_profiles WHERE player=?")
    for(const [id,style] of Object.entries(styles)){
      addVersion.run(id,(epochs[id]??0)+1,style)
      remove.run(id)
    }
  }

  function settle(table,session,game,participants=game.ids) {
    if(!game.adaptive||!game.result||!advance.run(table,'shared',session,game.hand).changes)return
    const native=summaries(game), epochs=currentEpochs()
    const {entered,faced}=preflopObservations(game.events)
    participants.forEach((id,seat)=>{
      if(id===null||id===undefined||id==='hero')return
      const player=String(id),epoch=game.opponentEpochs?.[player]??0
      if((epochs[player]??0)!==epoch)return
      if(/^\d+$/.test(player)&&!db.prepare('SELECT 1 FROM lobby_players WHERE id=?').get(Number(player)))return
      const key=['shared','*',player,epoch],stats=readStats(...key)
      const observation={...native[seat],weightedHands:1,weightedVpip:Number(entered.has(seat)),
        weightedFaced:Number(faced.has(seat)),weightedFolded:Number(faced.get(seat)===true)}
      for(const [name,value] of Object.entries(observation))stats[name]=(stats[name]??0)+value
      write.run(...key,JSON.stringify(stats),session,game.hand,table)
    })
  }

  function decision(game,actors,observer) {
    const stats={}
    for(const id of actors){
      if(id==null)continue
      const player=String(id)
      if(player===observer)continue
      const {weightedHands,weightedVpip,weightedFaced,weightedFolded,...native}=readStats('shared','*',player,game.opponentEpochs?.[player]??0)
      if(native.hands)stats[player]=native
    }
    return {stats}
  }

  function tendencies(ids,actors,epochs){
    return Object.fromEntries(actors.flatMap((actor,i)=>{
      if(actor==null)return []
      const player=String(actor)
      const data=readStats('shared','*',player,epochs[player]??0)
      const trend=opponentTendency(data.weightedHands??0,data.weightedVpip,data.weightedFaced,data.weightedFolded)
      return trend?[[ids[i],trend]]:[]
    }))
  }

  function summary() {
    return db.prepare(`SELECT o.player,o.epoch,o.stats,o.last_session,o.last_hand,o.last_table,v.style
      FROM opponent_profiles o LEFT JOIN bot_style_versions v ON o.player=v.player AND o.epoch=v.epoch
      WHERE o.table_key='shared' ORDER BY o.player,o.epoch DESC`).all().map(row=>{
        const stats=JSON.parse(row.stats)
        return {id:row.player,epoch:row.epoch,style:row.style,hands:stats.hands??0,
          weightedHands:stats.weightedHands??0,session:row.last_session,hand:row.last_hand,table:row.last_table}
      })
  }

  function forgetHumans(ids) {
    const remove=db.prepare('DELETE FROM opponent_profiles WHERE player=? OR observer=?')
    for(const id of ids)remove.run(String(id),String(id))
  }

  let cleanedDay
  function recordDecision(table,player,details) {
    if(!details)return
    const day=Math.floor(Date.now()/86_400_000)
    db.prepare(`INSERT INTO metacap_decision_stats VALUES(?,?,?,?,?,1,?,?)
      ON CONFLICT(day,table_key,player,engine,reason) DO UPDATE SET
       n=n+1,total_ms=total_ms+excluded.total_ms,max_ms=max(max_ms,excluded.max_ms)`)
      .run(day,table,player,details.engine,details.reason??'',details.ms,details.ms)
    if(cleanedDay!==day){
      db.prepare('DELETE FROM metacap_decision_stats WHERE day<?').run(day-6)
      cleanedDay=day
    }
  }

  function decisions(table) {
    return db.prepare(`SELECT player,engine,reason,sum(n) AS count,
      round(sum(total_ms)/sum(n),2) AS avgMs,round(max(max_ms),2) AS maxMs
      FROM metacap_decision_stats WHERE table_key=? AND day>=?
      GROUP BY player,engine,reason ORDER BY player,engine,reason`).all(table,Math.floor(Date.now()/86_400_000)-6)
  }

  function removeTable(table) {
    for(const name of ['opponent_profiles','opponent_profile_progress','metacap_migration_cursors','metacap_decision_stats']){
      db.prepare('DELETE FROM '+name+' WHERE table_key=?').run(table)
    }
  }

  return {migrate,migrateShared,currentEpochs,changeStyles,resetRobots,settle,decision,tendencies,summary,forgetHumans,recordDecision,decisions,removeTable}
}
