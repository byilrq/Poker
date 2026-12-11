import {db,atomic,RESET_FUNDS,PRIVATE_PLAYER_ID,playerStats,ownerBalance,ownerReserved,recordOwnerPoint,settleOwner} from './storage.mjs'

db.exec(`
CREATE TABLE IF NOT EXISTS lobby_players(id INTEGER PRIMARY KEY AUTOINCREMENT,nickname TEXT NOT NULL,nickname_key TEXT NOT NULL UNIQUE,
  balance INTEGER NOT NULL,hands INTEGER NOT NULL DEFAULT 0,refills INTEGER NOT NULL DEFAULT 0,created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS lobby_devices(browser TEXT PRIMARY KEY,player INTEGER NOT NULL REFERENCES lobby_players(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS lobby_points(player INTEGER NOT NULL REFERENCES lobby_players(id) ON DELETE CASCADE,
  sample INTEGER NOT NULL,balance INTEGER NOT NULL,PRIMARY KEY(player,sample));
`)
// Every player carries a cumulative won/lost total; the balance in lobby_players is
// bookkeeping that may go negative, because seats always buy in.
if(!db.prepare('PRAGMA table_info(lobby_players)').all().some(c=>c.name==='net'))
  db.prepare('ALTER TABLE lobby_players ADD COLUMN net INTEGER NOT NULL DEFAULT 0').run()

export const LOBBY_PLAYER_LIMIT=30
export const PRIVATE_PLAYER_NAME='闲'
export const playerTag=id=>String(id).padStart(4,'0')
export function lobbyNickname(value){
  if(value===undefined)return undefined
  if(typeof value!=='string')throw Error('昵称格式无效')
  const name=value.trim().normalize('NFC')
  if([...name].length>12||/[\p{C}]/u.test(name))throw Error('昵称最多 12 个字符，不允许控制字符')
  if(!name)throw Error('请输入昵称')
  return name
}
const nameKey=name=>name.toLowerCase()
export function lobbyPlayer(id){return db.prepare('SELECT * FROM lobby_players WHERE id=?').get(id)}
export function lobbyDevice(key){
  return key?db.prepare('SELECT player FROM lobby_devices WHERE browser=?').get(key)?.player:null
}
export function firstLobbyBrowser(id){
  return db.prepare('SELECT browser FROM lobby_devices WHERE player=? ORDER BY rowid LIMIT 1').get(id)?.browser
}
function addPoint(id,value){
  db.prepare(`INSERT INTO lobby_points SELECT ?,coalesce(max(sample)+1,0),? FROM lobby_points WHERE player=?`).run(id,value,id)
}
function availablePlayerId(){
  const occupied=new Set(db.prepare('SELECT id FROM lobby_players').all().map(row=>row.id))
  for(let id=2;id<=LOBBY_PLAYER_LIMIT;id++)if(!occupied.has(id))return id
  return null
}

function tableExists(name){
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
}

function movePlayer(from,to){
  db.prepare(`INSERT INTO lobby_players(id,nickname,nickname_key,balance,hands,refills,created)
    SELECT ?,nickname,char(1) || id,balance,hands,refills,created
      FROM lobby_players WHERE id=?`).run(to,from)
  db.prepare('UPDATE lobby_devices SET player=? WHERE player=?').run(to,from)
  db.prepare('UPDATE lobby_points SET player=? WHERE player=?').run(to,from)
  db.prepare("UPDATE poker_stats SET player=? WHERE scope='lobby-human' AND room=0 AND player=?").run(String(to),String(from))
  db.prepare("UPDATE opponent_profiles SET player=? WHERE player=?").run(String(to),String(from))
  if(tableExists('public_replays')){
    db.prepare(`UPDATE public_replays SET participants=(SELECT json_group_array(CASE WHEN type='integer' AND value=? THEN ? ELSE value END)
      FROM json_each(public_replays.participants))
      WHERE EXISTS(SELECT 1 FROM json_each(public_replays.participants) WHERE type='integer' AND value=?)`).run(from,to,from)
  }
  if(tableExists('public_table')){
    const current=db.prepare('SELECT state FROM public_table WHERE id=1').get()
    if(current){
      const state=JSON.parse(current.state)
      for(const player of [...(state.owners??[]),...(state.active??[])])if(player?.key===from)player.key=to
      db.prepare('UPDATE public_table SET version=version+1,state=? WHERE id=1').run(JSON.stringify(state))
    }
  }
  const {nickname,nickname_key}=lobbyPlayer(from)
  db.prepare('DELETE FROM lobby_players WHERE id=?').run(from)
  db.prepare('UPDATE lobby_players SET nickname=?,nickname_key=? WHERE id=?').run(nickname,nickname_key,to)
  // Keep private identity references only when migrating the designated owner.
  if(nickname===PRIVATE_PLAYER_NAME){
    db.prepare(`UPDATE rooms SET state=json_set(state,'$.game.privatePlayer',?)
      WHERE json_extract(state,'$.game.privatePlayer')=?`).run(to,from)
  }else{
    db.prepare(`UPDATE rooms SET state=json_remove(state,'$.game.privatePlayer')
      WHERE json_extract(state,'$.game.privatePlayer')=?`).run(from)
  }
}

atomic(()=>{
  if(db.prepare("SELECT 1 FROM app_meta WHERE key='reserved-private-owner-v1'").get())return
  const owner=db.prepare('SELECT id FROM lobby_players WHERE nickname_key=?').get(PRIVATE_PLAYER_NAME)
  const first=lobbyPlayer(PRIVATE_PLAYER_ID)
  if(first&&owner?.id!==PRIVATE_PLAYER_ID){
    const next=availablePlayerId()??db.prepare('SELECT max(id)+1 id FROM lobby_players').get().id
    movePlayer(PRIVATE_PLAYER_ID,next)
  }
  if(owner&&owner.id!==PRIVATE_PLAYER_ID)movePlayer(owner.id,PRIVATE_PLAYER_ID)
  if(!lobbyPlayer(PRIVATE_PLAYER_ID)){
    db.prepare('INSERT INTO lobby_players(id,nickname,nickname_key,balance) VALUES(?,?,?,?)')
      .run(PRIVATE_PLAYER_ID,PRIVATE_PLAYER_NAME,PRIVATE_PLAYER_NAME,RESET_FUNDS)
    addPoint(PRIVATE_PLAYER_ID,0)
  }
  db.exec("INSERT INTO app_meta VALUES('reserved-private-owner-v1','1')")
})

// Idempotent migration: the existing lobby account is the single source of truth.
// Honor both pre-upgrade live hands, even if the old independent balances allowed more chips than the owner currently has.
atomic(()=>{
  if(!db.prepare("INSERT OR IGNORE INTO app_meta VALUES('shared-owner-bankroll-v1','1')").run().changes)return
  const minimum=ownerReserved('private')+ownerReserved('lobby')
  const balance=ownerBalance()
  if(balance<minimum){
    db.prepare('UPDATE lobby_players SET balance=? WHERE id=?').run(minimum,PRIVATE_PLAYER_ID)
    recordOwnerPoint(minimum)
  }
})
export function claimLobbyPlayer(key,name,legacy=false){
  let player=db.prepare('SELECT id FROM lobby_players WHERE nickname_key=?').get(nameKey(name))?.id
  if(!player){
    const free=availablePlayerId()
    if(!legacy&&(free===null||db.prepare('SELECT count(*) AS n FROM lobby_players').get().n>=LOBBY_PLAYER_LIMIT))
      throw Object.assign(Error('大厅真人已注册满 30 个，请联系管理员释放名额'),{status:409})
    player=free??db.prepare('SELECT max(id)+1 id FROM lobby_players').get().id
    db.prepare('INSERT INTO lobby_players(id,nickname,nickname_key,balance) VALUES(?,?,?,?)')
      .run(player,name,nameKey(name),RESET_FUNDS)
    addPoint(player,0)
  }
  db.prepare(`INSERT INTO lobby_devices VALUES(?,?) ON CONFLICT(browser) DO UPDATE SET player=excluded.player`).run(key,player)
  return player
}
export function migrateLobbyPlayer(key,name){
  const bound=lobbyDevice(key)
  if(bound)return bound
  const duplicate=db.prepare('SELECT 1 FROM lobby_players WHERE nickname_key=?').get(nameKey(name))
  return claimLobbyPlayer(key,duplicate?[...name].slice(0,5).join('')+'-'+key.slice(0,6):name,true)
}
export function settleLobbyPlayer(id,delta){
  if(id===PRIVATE_PLAYER_ID)return settleOwner(delta)
  const {net}=db.prepare(`UPDATE lobby_players SET balance=balance+?,net=net+?,hands=hands+1
    WHERE id=? RETURNING net`).get(delta,delta,id)
  if(net===undefined)return
  addPoint(id,net)
}
// 清空**所有**真人（除管理员 #0001）的手数/补码/累计盈亏/曲线点/大厅统计。
// ⚠️ 2026-12-11 起**没有任何调用点**：大厅机器人重置不再动真人数据，真人只能靠删除玩家清除。
// 保留此函数只为「以后真要做一键清空全部真人历史」的管理按钮，别顺手接回重置流程。
export function resetLobbyPlayerHistory(){
  db.prepare('DELETE FROM lobby_points WHERE player<>?').run(PRIVATE_PLAYER_ID)
  db.prepare('INSERT INTO lobby_points SELECT id,0,0 FROM lobby_players WHERE id<>?').run(PRIVATE_PLAYER_ID)
  db.prepare('UPDATE lobby_players SET hands=0,refills=0,net=0 WHERE id<>?').run(PRIVATE_PLAYER_ID)
  db.prepare("DELETE FROM poker_stats WHERE scope='lobby-human' AND room=0 AND player<>?").run(String(PRIVATE_PLAYER_ID))
}
export function lobbyPlayers(){
  return db.prepare('SELECT id,nickname,balance,net,hands,refills,created FROM lobby_players ORDER BY id').all()
    .map(row=>({...row,tag:playerTag(row.id)}))
}
export function lobbyPlayerProfile(id){
  const row=lobbyPlayer(id)
  if(!row)throw Error('玩家不存在')
  const samples=db.prepare('SELECT max(sample) AS last FROM lobby_points WHERE player=?').get(id).last
  // 曲线只展示最近 3000 手走势（分桶仍按窗口做 min/max）；player.profit 仍是全历史累计。
  const WINDOW=3000
  const from=Math.max(0,(samples??0)-WINDOW+1)
  const bucket=Math.max(1,Math.ceil((samples-from+1)/120))
  const points=db.prepare(`WITH ranked AS (
    SELECT sample AS hand,balance,row_number() OVER (PARTITION BY CAST(sample/? AS INTEGER) ORDER BY balance,sample) AS low,
      row_number() OVER (PARTITION BY CAST(sample/? AS INTEGER) ORDER BY balance DESC,sample DESC) AS high
    FROM lobby_points WHERE player=? AND sample>=?
  ) SELECT hand,balance,balance AS profit FROM ranked WHERE low=1 OR high=1 OR hand IN (?,?) ORDER BY hand`)
    .all(bucket,bucket,id,from,from,samples)
  return {id,nickname:row.nickname,tag:playerTag(id),series:'net',
    player:{balance:row.balance,profit:row.net??0,hands:row.hands,refills:row.refills},
    stats:playerStats('lobby-human',0,id),points,...(from>0?{windowHands:WINDOW}:{})}
}
export function resetLobbyOwner(){
  db.prepare('UPDATE lobby_players SET balance=?,hands=0,refills=0,net=0 WHERE id=?').run(RESET_FUNDS,PRIVATE_PLAYER_ID)
  db.prepare('DELETE FROM lobby_points WHERE player=?').run(PRIVATE_PLAYER_ID)
  db.prepare("DELETE FROM poker_stats WHERE scope='lobby-human' AND room=0 AND player=?").run(String(PRIVATE_PLAYER_ID))
  addPoint(PRIVATE_PLAYER_ID,0)
}
export function deleteLobbyPlayer(id){
  if(!Number.isSafeInteger(id)||id<2)throw Error('闲 #0001 是管理员，只能重置')
  if(!db.prepare('DELETE FROM lobby_players WHERE id=?').run(id).changes)throw Error('玩家不存在')
  db.prepare("DELETE FROM poker_stats WHERE scope='lobby-human' AND room=0 AND player=?").run(String(id))
  db.prepare("DELETE FROM lobby_opponent_memory WHERE scope='lobby-human' AND player=?").run(String(id))
}
