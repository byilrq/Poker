import {db,RESET_FUNDS,playerStats} from './storage.mjs'

db.exec(`
CREATE TABLE IF NOT EXISTS lobby_players(id INTEGER PRIMARY KEY AUTOINCREMENT,nickname TEXT NOT NULL,nickname_key TEXT NOT NULL UNIQUE,
  balance INTEGER NOT NULL,hands INTEGER NOT NULL DEFAULT 0,refills INTEGER NOT NULL DEFAULT 0,created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS lobby_devices(browser TEXT PRIMARY KEY,player INTEGER NOT NULL REFERENCES lobby_players(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS lobby_points(player INTEGER NOT NULL REFERENCES lobby_players(id) ON DELETE CASCADE,
  sample INTEGER NOT NULL,balance INTEGER NOT NULL,PRIMARY KEY(player,sample));
`)

export const playerTag=id=>String(id).padStart(4,'0')
const nameKey=name=>name.toLowerCase()
export function lobbyPlayer(id){return db.prepare('SELECT * FROM lobby_players WHERE id=?').get(id)}
export function lobbyDevice(key){
  return key?db.prepare('SELECT player FROM lobby_devices WHERE browser=?').get(key)?.player:null
}
export function firstLobbyBrowser(id){
  return db.prepare('SELECT browser FROM lobby_devices WHERE player=? ORDER BY rowid LIMIT 1').get(id)?.browser
}
function addPoint(id,balance){
  db.prepare(`INSERT INTO lobby_points SELECT ?,coalesce(max(sample)+1,0),? FROM lobby_points WHERE player=?`).run(id,balance,id)
}
export function claimLobbyPlayer(key,name){
  let player=db.prepare('SELECT id FROM lobby_players WHERE nickname_key=?').get(nameKey(name))?.id
  if(!player){
    player=Number(db.prepare('INSERT INTO lobby_players(nickname,nickname_key,balance) VALUES(?,?,?)')
      .run(name,nameKey(name),RESET_FUNDS).lastInsertRowid)
    addPoint(player,RESET_FUNDS)
  }
  db.prepare(`INSERT INTO lobby_devices VALUES(?,?) ON CONFLICT(browser) DO UPDATE SET player=excluded.player`).run(key,player)
  return player
}
export function migrateLobbyPlayer(key,name){
  const bound=lobbyDevice(key)
  if(bound)return bound
  const duplicate=db.prepare('SELECT 1 FROM lobby_players WHERE nickname_key=?').get(nameKey(name))
  return claimLobbyPlayer(key,duplicate?[...name].slice(0,5).join('')+'-'+key.slice(0,6):name)
}
export function settleLobbyPlayer(id,delta){
  const balance=db.prepare('UPDATE lobby_players SET balance=balance+?,hands=hands+1 WHERE id=? RETURNING balance').get(delta,id)?.balance
  if(balance===undefined)return
  addPoint(id,balance)
  if(balance<=0){
    db.prepare('UPDATE lobby_players SET balance=?,refills=refills+1 WHERE id=?').run(RESET_FUNDS,id)
    addPoint(id,RESET_FUNDS)
  }
}
export function lobbyPlayers(){
  return db.prepare('SELECT id,nickname,balance,hands,refills,created FROM lobby_players ORDER BY id').all()
    .map(row=>({...row,tag:playerTag(row.id)}))
}
export function lobbyPlayerProfile(id){
  const row=lobbyPlayer(id)
  if(!row)throw Error('玩家不存在')
  const opening=db.prepare('SELECT balance FROM lobby_points WHERE player=? AND sample=0').get(id).balance
  const samples=db.prepare('SELECT max(sample) AS last FROM lobby_points WHERE player=?').get(id).last
  const bucket=Math.max(1,Math.ceil((samples+1)/120))
  const points=db.prepare(`WITH ranked AS (
    SELECT sample AS hand,balance,row_number() OVER (PARTITION BY sample/? ORDER BY balance,sample) AS low,
      row_number() OVER (PARTITION BY sample/? ORDER BY balance DESC,sample DESC) AS high
    FROM lobby_points WHERE player=?
  ) SELECT hand,balance,balance-? AS profit FROM ranked WHERE low=1 OR high=1 OR hand IN (0,?) ORDER BY hand`)
    .all(bucket,bucket,id,opening,samples)
  return {id,nickname:row.nickname,tag:playerTag(id),player:{balance:row.balance,profit:row.balance-opening,hands:row.hands,refills:row.refills},
    stats:playerStats('lobby-human',0,id),points}
}
export function deleteLobbyPlayer(id){
  if(!db.prepare('DELETE FROM lobby_players WHERE id=?').run(id).changes)throw Error('玩家不存在')
  db.prepare("DELETE FROM poker_stats WHERE scope='lobby-human' AND room=0 AND player=?").run(String(id))
}
