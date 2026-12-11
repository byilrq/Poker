import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, createHash } from 'node:crypto'
import { profiles, bots } from './poker.mjs'
import { createOpponentMemory } from './opponent-memory.mjs'
import { archiveWorthy, handStats } from './poker-stats.mjs'
import { botStylePresets, defaultBotStyles } from './strategies/profiles.mjs'

export const folder=process.env.ARENA_DATA || 'data'
mkdirSync(folder,{recursive:true})
export const db=new DatabaseSync(join(folder,'arena.sqlite'))
db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS rooms(id INTEGER PRIMARY KEY, token TEXT UNIQUE, recovery TEXT UNIQUE, version INTEGER NOT NULL, due INTEGER, state TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS rooms_due ON rooms(due) WHERE due IS NOT NULL;
CREATE TABLE IF NOT EXISTS audit(room INTEGER, version INTEGER, kind TEXT, data TEXT, at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(room,version));
CREATE TABLE IF NOT EXISTS hands(room INTEGER, hand INTEGER, data TEXT, PRIMARY KEY(room,hand));
CREATE TABLE IF NOT EXISTS ledger(room INTEGER, hand INTEGER, seq INTEGER, player TEXT, action TEXT, chips INTEGER, street INTEGER, data TEXT, PRIMARY KEY(room,hand,seq));
CREATE TABLE IF NOT EXISTS points(room INTEGER, player TEXT, epoch INTEGER, hand INTEGER, balance INTEGER, profit INTEGER, bb INTEGER, PRIMARY KEY(room,player,epoch,hand));
CREATE TABLE IF NOT EXISTS capital(id INTEGER PRIMARY KEY,room INTEGER, hand INTEGER, player TEXT, epoch INTEGER, kind TEXT, amount INTEGER, balance INTEGER, at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS devices(token TEXT PRIMARY KEY, room INTEGER REFERENCES rooms(id));
CREATE TABLE IF NOT EXISTS bookmarks(room INTEGER, hand INTEGER, PRIMARY KEY(room,hand), FOREIGN KEY(room,hand) REFERENCES hands(room,hand));
`)
export function atomic(fn) {
  db.exec('BEGIN IMMEDIATE')
  try { const out=fn(); db.exec('COMMIT'); return out }
  catch(e) { db.exec('ROLLBACK'); throw e }
}
export const token=()=>randomBytes(24).toString('hex')
export const digest=value=>createHash('sha256').update(value).digest('hex')
export const defaults={seats:6,watch:false,sb:10,bb:20,depth:100,lineup:['owl',...bots.filter(b=>b!=='owl')],provider:'local',model:'@cf/meta/llama-3.3-70b-instruct-fp8-fast',timeout:15,cloudPerHand:2,trainingEnabled:false,trainingStyle:'balanced'}
export function initial() {
  return {settings:structuredClone(defaults),players:Object.fromEntries(Object.keys(profiles).map(id=>[id,{balance:20000,epoch:1,hands:0,vpip:0,pfr:0,profit:0,netBB:0}])), game:null,hand:0,running:false,newTable:true,notice:''}
}
db.exec(`CREATE TABLE IF NOT EXISTS room_sequence(id INTEGER PRIMARY KEY CHECK(id=1),last INTEGER NOT NULL);
INSERT OR IGNORE INTO room_sequence SELECT 1,coalesce(max(id),0) FROM rooms;
UPDATE room_sequence SET last=max(last,(SELECT coalesce(max(id),0) FROM rooms)) WHERE id=1;`)
// Only one active private room; preserve additional legacy rooms for offline recovery.
if(!db.prepare("PRAGMA table_info(rooms)").all().some(c=>c.name==='archived'))db.exec('ALTER TABLE rooms ADD COLUMN archived INTEGER NOT NULL DEFAULT 0')
db.exec(`UPDATE rooms SET archived=1,due=NULL WHERE archived=0 AND id<>(SELECT min(id) FROM rooms WHERE archived=0);
CREATE TABLE IF NOT EXISTS app_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bot_bankroll(bot TEXT PRIMARY KEY,balance INTEGER NOT NULL CHECK(balance>=0));
CREATE TABLE IF NOT EXISTS bot_reservations(table_key TEXT NOT NULL,bot TEXT NOT NULL REFERENCES bot_bankroll(bot),amount INTEGER NOT NULL CHECK(amount>0),PRIMARY KEY(table_key,bot));
CREATE TABLE IF NOT EXISTS lobby_bot_bankroll(bot TEXT PRIMARY KEY,balance INTEGER NOT NULL CHECK(balance>=0));
CREATE TABLE IF NOT EXISTS robot_fund_points(scope TEXT NOT NULL CHECK(scope IN ('private','lobby')),bot TEXT NOT NULL,
  sample INTEGER NOT NULL,balance INTEGER NOT NULL,PRIMARY KEY(scope,bot,sample));
CREATE TABLE IF NOT EXISTS lobby_bot_stack_points(bot TEXT NOT NULL,period INTEGER NOT NULL,
  sample INTEGER NOT NULL,balance INTEGER NOT NULL,PRIMARY KEY(bot,period,sample));
CREATE TABLE IF NOT EXISTS poker_stats(scope TEXT NOT NULL,room INTEGER NOT NULL,player TEXT NOT NULL,data TEXT NOT NULL,
  PRIMARY KEY(scope,room,player));`)
// Balances are bookkeeping now: every seat always buys in, so a balance may go negative
// and the cumulative total is the only performance number. Rebuild the two bankroll
// tables without CHECK(balance>=0), then give every subject a `net` column.
for(const name of ['bot_bankroll','lobby_bot_bankroll']){
  const table=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name)
  if(!table||!table.sql.includes('CHECK(balance>=0)'))continue
  const columns=table.sql.slice(table.sql.indexOf('(')+1,table.sql.lastIndexOf(')')).replaceAll(' CHECK(balance>=0)','')
  db.exec('PRAGMA foreign_keys=OFF')
  db.exec('BEGIN IMMEDIATE')
  db.exec(`CREATE TABLE ${name}_rebuilt(${columns});`)
  db.exec(`INSERT INTO ${name}_rebuilt SELECT * FROM ${name};`)
  db.exec(`DROP TABLE ${name};ALTER TABLE ${name}_rebuilt RENAME TO ${name};`)
  db.exec('COMMIT')
  db.exec('PRAGMA foreign_keys=ON')
}
for(const name of ['bot_bankroll','lobby_bot_bankroll'])
  if(!db.prepare(`PRAGMA table_info(${name})`).all().some(c=>c.name==='net'))
    db.prepare(`ALTER TABLE ${name} ADD COLUMN net INTEGER NOT NULL DEFAULT 0`).run()
if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lobby_bot_profit'").get()){
  db.exec(`UPDATE lobby_bot_bankroll SET net=coalesce((SELECT net FROM lobby_bot_profit
    WHERE lobby_bot_profit.bot=lobby_bot_bankroll.bot),net);DROP TABLE lobby_bot_profit;`)
}
export const PRIVATE_LIMIT=1
export const PRIVATE_TABLE_NUMBER=6
export const PRIVATE_PLAYER_ID=1
// Historical default; live hands use the shared chip rules below.
export const BUY_IN=2000
const defaultChipRules={sb:defaults.sb,bb:defaults.bb,buyIn:BUY_IN,cashoutMultiple:10,archiveThreshold:100}
const chipRuleKey='shared-chip-rules-v1'
function validChipRules(r){
  const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max
  if(!r||!int(r.sb,1,10000)||!int(r.bb,r.sb+1,100000))throw Error('盲注无效：小盲必须小于大盲')
  if(!int(r.buyIn,r.bb,1000000))throw Error('上桌筹码须为不少于大盲、最多 1,000,000 的整数')
  if(!int(r.cashoutMultiple,1,1000))throw Error('落袋为安倍数须为 1 至 1000 的整数')
  if(!int(r.archiveThreshold,1,1000))throw Error('牌谱归档门槛须为 1 至 1000 个大盲的整数')
  return {sb:r.sb,bb:r.bb,buyIn:r.buyIn,cashoutMultiple:r.cashoutMultiple,archiveThreshold:r.archiveThreshold}
}
// On upgrade, preserve valid custom private blinds, which now also apply to the lobby.
const legacyChipState=db.prepare('SELECT state FROM rooms WHERE archived=0 LIMIT 1').get()
const legacyChipSettings=legacyChipState?JSON.parse(legacyChipState.state).settings:null
let initialChipRules=defaultChipRules
if(legacyChipSettings){
  try{initialChipRules=validChipRules({...defaultChipRules,sb:legacyChipSettings.sb,bb:legacyChipSettings.bb})}catch{}
}
db.prepare('INSERT OR IGNORE INTO app_meta VALUES(?,?)').run(chipRuleKey,JSON.stringify(initialChipRules))
// Merge over defaults so rows written before `archiveThreshold` existed still read it.
export function chipRules(){return {...defaultChipRules,...JSON.parse(db.prepare('SELECT value FROM app_meta WHERE key=?').get(chipRuleKey).value)}}
export function setChipRules(input){
  const rules=validChipRules(input)
  db.prepare('UPDATE app_meta SET value=? WHERE key=?').run(JSON.stringify(rules),chipRuleKey)
  return rules
}
export function cashoutReached(game,rules){
  return Boolean(game?.result&&game.stacks.some(chips=>chips>=rules.buyIn*rules.cashoutMultiple))
}
export function buyInChanged(game,rules){
  return Boolean(game&&(game.buyIn??BUY_IN)!==rules.buyIn)
}
export const RESET_FUNDS=1_000_000
const replayPageSize=20
db.exec(`CREATE TABLE IF NOT EXISTS lobby_opponent_memory(
  scope TEXT NOT NULL, player TEXT NOT NULL, hands INTEGER NOT NULL, vpip INTEGER NOT NULL,
  faced INTEGER NOT NULL, folded INTEGER NOT NULL, PRIMARY KEY(scope,player))`)

if(!db.prepare('PRAGMA table_info(lobby_opponent_memory)').all().some(column=>column.name==='epoch'))
  db.exec('ALTER TABLE lobby_opponent_memory ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0')

export function playerStats(scope,room,id){
  const row=db.prepare('SELECT data FROM poker_stats WHERE scope=? AND room=? AND player=?').get(scope,room,String(id))
  return row?JSON.parse(row.data):null
}
export function recordStats(scope,room,id,game,seat){
  const stats=handStats(game,seat),previous=playerStats(scope,room,id)
  for(const key of Object.keys(stats))stats[key]+=previous?.[key]??0
  db.prepare(`INSERT INTO poker_stats VALUES(?,?,?,?) ON CONFLICT(scope,room,player) DO UPDATE SET data=excluded.data`)
    .run(scope,room,String(id),JSON.stringify(stats))
}
atomic(()=>{
  if(db.prepare("SELECT 1 FROM app_meta WHERE key='poker-stats-v1'").get())return
  for(const row of db.prepare('SELECT h.room,h.data FROM hands h JOIN rooms r ON r.id=h.room WHERE r.archived=0').iterate()){
    const g=JSON.parse(row.data)
    g.ids.forEach((id,i)=>recordStats('private',row.room,id,g,i))
  }
  db.prepare("INSERT INTO app_meta VALUES('poker-stats-v1','1')").run()
})
atomic(()=>{
  if(db.prepare("SELECT 1 FROM app_meta WHERE key='selective-replays-v1'").get())return
  db.exec(`INSERT INTO lobby_opponent_memory(scope,player,hands,vpip,faced,folded)
    SELECT scope,player,json_extract(data,'$.hands'),json_extract(data,'$.vpip'),
      json_extract(data,'$.facedRaise'),json_extract(data,'$.foldedToRaise')
      FROM poker_stats WHERE scope IN ('lobby-bot','lobby-human') AND room=0
    ON CONFLICT(scope,player) DO NOTHING`)
  const discard=[]
  for(const {room,hand,data} of db.prepare('SELECT room,hand,data FROM hands').iterate()){
    if(!archiveWorthy(JSON.parse(data)))discard.push([room,hand])
  }
  const deleteBookmark=db.prepare('DELETE FROM bookmarks WHERE room=? AND hand=?')
  const deleteHand=db.prepare('DELETE FROM hands WHERE room=? AND hand=?')
  for(const key of discard){deleteBookmark.run(...key);deleteHand.run(...key)}
  db.exec(`DELETE FROM ledger WHERE NOT EXISTS(SELECT 1 FROM hands WHERE hands.room=ledger.room AND hands.hand=ledger.hand);
    INSERT INTO app_meta VALUES('selective-replays-v1','1')`)
})

export function lobbyTurnSeconds(){
  return Number(db.prepare("SELECT value FROM app_meta WHERE key='lobby-turn-seconds'").get()?.value??20)
}
export function setLobbyTurnSeconds(seconds){
  if(!Number.isSafeInteger(seconds)||seconds<1||seconds>600)throw Error('大厅出牌时限须为 1 至 600 秒的整数')
  db.prepare(`INSERT INTO app_meta VALUES('lobby-turn-seconds',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(seconds))
}
export function lobbyBotDelay(){
  return Number(db.prepare("SELECT value FROM app_meta WHERE key='lobby-bot-delay'").get()?.value??2)
}
export function setLobbyBotDelay(seconds){
  if(!Number.isFinite(seconds)||seconds<0||seconds>60)throw Error('大厅机器人间隔须为 0 至 60 秒')
  db.prepare(`INSERT INTO app_meta VALUES('lobby-bot-delay',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(seconds))
}
export function lobbyAutoTurn(){
  return Number(db.prepare("SELECT value FROM app_meta WHERE key='lobby-auto-turn'").get()?.value??1)
}
export function setLobbyAutoTurn(seconds){
  if(!Number.isFinite(seconds)||seconds<0||seconds>60)throw Error('自动对战操作间隔须为 0 至 60 秒')
  db.prepare(`INSERT INTO app_meta VALUES('lobby-auto-turn',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(seconds))
}
export function lobbyAutoSettle(){
  return Number(db.prepare("SELECT value FROM app_meta WHERE key='lobby-auto-settle'").get()?.value??3)
}
export function setLobbyAutoSettle(seconds){
  if(!Number.isFinite(seconds)||seconds<0||seconds>60)throw Error('自动对战结算间隔须为 0 至 60 秒')
  db.prepare(`INSERT INTO app_meta VALUES('lobby-auto-settle',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(seconds))
}
export function lobbySeatOpen(){
  return db.prepare("SELECT value FROM app_meta WHERE key='lobby-seat-open'").get()?.value!=='0'
}
export function setLobbySeatOpen(open){
  if(typeof open!=='boolean')throw Error('大厅上桌开关设置无效')
  db.prepare(`INSERT INTO app_meta VALUES('lobby-seat-open',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(open?'1':'0')
}
export function botStyles(){
  const row=db.prepare("SELECT value FROM app_meta WHERE key='bot-styles'").get()
  if(!row)return defaultBotStyles
  const styles=JSON.parse(row.value)
  return Object.fromEntries(bots.map(id=>[id,styles[id]==='adaptive'?'balanced':styles[id]]))
}
export const opponentMemory=createOpponentMemory(db,folder)
atomic(()=>{
  opponentMemory.migrate(botStyles())
  opponentMemory.migrateShared()
})

export function setBotStyles(styles){
  if(!styles||typeof styles!=='object'||Array.isArray(styles))throw Error('机器人牌风设置无效')
  const entries=Object.entries(styles)
  if(entries.length!==bots.length||entries.some(([id,style])=>!bots.includes(id)||typeof style!=='string'||!Object.hasOwn(botStylePresets,style)))
    throw Error('请为每只机器人选择有效的牌风')
  opponentMemory.changeStyles(botStyles(),styles)
  db.prepare(`INSERT INTO app_meta VALUES('bot-styles',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify(styles))
}
// 对手记忆：**恒开**（2026-12-11 删掉设置页「使用对手记忆（大厅与私人桌共用）」勾选框，默认所有策略都启用）。
// 为什么不再给关：① 加权/metacap 的决策与 Deep CFR 的剥削层都读画像，关掉＝机器人集体变钝且界面上看不出原因；
// ② 训练样本与线上必须同源（train/README：线上若关 strategy-memory ⇒ 特征分布漂移，权重白训）；
// ③ 「没有画像就按均衡打」已由 POKER_OPP_PROFILE 在推理侧单独控制，不需要全局开关再管一遍。
// app_meta 里遗留的 'strategy-memory' 值不再被读取（保持原样便于回滚旧版）；写它的 setStrategyMemory 已删除，
// 免得留下「界面/接口看起来能关、其实没关」的第三条路径。
export function strategyMemoryEnabled(){return true}
export const privateRow=()=>db.prepare('SELECT id,version,state,due FROM rooms WHERE archived=0 LIMIT 1').get()
export const privateKey=id=>'private:'+id
export const privateParticipants=game=>game.ids.map(id=>id==='hero'?
  (game.privatePlayer===PRIVATE_PLAYER_ID?PRIVATE_PLAYER_ID:null):id)
export function metaSecret(){db.prepare('INSERT OR IGNORE INTO app_meta VALUES(?,?)').run('private-session-secret',token());return db.prepare('SELECT value FROM app_meta WHERE key=?').get('private-session-secret').value}
// Seed from the retained original private table (including any unfinished hand).
atomic(()=>{
  if(db.prepare('SELECT count(*) n FROM bot_bankroll').get().n)return
  const row=privateRow(),s=row&&JSON.parse(row.state)
  for(const id of bots)db.prepare('INSERT INTO bot_bankroll(bot,balance) VALUES(?,?)').run(id,Math.max(0,s?.players?.[id]?.balance??20000))
  const g=s?.game
  if(g&&!g.result)for(const [i,id] of g.ids.entries())if(bots.includes(id)){
    const amount=g.initial[i];if(amount>0){
      db.prepare('UPDATE bot_bankroll SET balance=max(balance,?) WHERE bot=?').run(amount,id)
      db.prepare('INSERT INTO bot_reservations VALUES(?,?,?)').run(privateKey(row.id),id,amount)
    }
  }
})
atomic(()=>{
  const oldPublicBuyIn=db.prepare("SELECT amount FROM bot_reservations WHERE table_key='public' AND bot=?")
  for(const id of bots)db.prepare('INSERT OR IGNORE INTO bot_bankroll(bot,balance) VALUES(?,20000)').run(id)
  for(const id of bots){
    const opening=Math.max(RESET_FUNDS,oldPublicBuyIn.get(id)?.amount??0)
    db.prepare('INSERT OR IGNORE INTO lobby_bot_bankroll(bot,balance) VALUES(?,?)').run(id,opening)
  }
  db.exec(`INSERT OR IGNORE INTO robot_fund_points SELECT 'private',bot,0,net FROM bot_bankroll;
    INSERT OR IGNORE INTO robot_fund_points SELECT 'lobby',bot,0,net FROM lobby_bot_bankroll;
    DELETE FROM bot_reservations WHERE table_key='public';`)
})
export function botFunds(){return Object.fromEntries(db.prepare(`SELECT b.bot,b.balance,b.net,coalesce(sum(r.amount),0) committed FROM bot_bankroll b LEFT JOIN bot_reservations r ON r.bot=b.bot GROUP BY b.bot`).all().map(({bot,balance,net,committed})=>[bot,{balance,net,committed,available:balance-committed}]))}
// `net` is the cumulative won/lost total and the only performance number. `balance` is
// bookkeeping that may go negative, because seats always buy in regardless of it.
export function lobbyBotFunds(){return Object.fromEntries(db.prepare('SELECT bot,balance,net FROM lobby_bot_bankroll')
  .all().map(({bot,balance,net})=>[bot,{balance,net}]))}
export function lobbyBotNet(id){return db.prepare('SELECT net FROM lobby_bot_bankroll WHERE bot=?').get(id)?.net??0}
export function ownerBalance(){
  const row=db.prepare('SELECT balance FROM lobby_players WHERE id=?').get(PRIVATE_PLAYER_ID)
  if(!row)throw Error('管理员账号不存在')
  return row.balance
}
export function ownerReserved(table){
  if(table==='private'){
    const row=privateRow(),g=row&&JSON.parse(row.state).game
    const i=g?.ids.indexOf('hero')??-1
    return g&&!g.result&&i>=0?g.initial[i]:0
  }
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='public_table'").get())return 0
  const row=db.prepare('SELECT state FROM public_table WHERE id=1').get()
  if(!row)return 0
  const s=JSON.parse(row.state),g=s.game
  if(!g||g.result)return 0
  return g.ids.reduce((n,id,i)=>n+(id.startsWith('human')&&s.active[Number(id.slice(5))-1]?.key===PRIVATE_PLAYER_ID?g.initial[i]:0),0)
}
export function ownerNet(){return db.prepare('SELECT net FROM lobby_players WHERE id=?').get(PRIVATE_PLAYER_ID)?.net??0}
export function recordOwnerPoint(value){
  db.prepare(`INSERT INTO lobby_points SELECT ?,coalesce(max(sample)+1,0),? FROM lobby_points WHERE player=?`).run(PRIVATE_PLAYER_ID,value,PRIVATE_PLAYER_ID)
}
export function settleOwner(delta){
  // The shared ledger is bookkeeping that may go negative; `net` is what the profile
  // and the curve show, so refills can never hide a loss.
  const {balance,net}=db.prepare(`UPDATE lobby_players SET balance=balance+?,net=net+?,hands=hands+1
    WHERE id=? RETURNING balance,net`).get(delta,delta,PRIVATE_PLAYER_ID)
  recordOwnerPoint(net)
  return balance
}
export function syncFunds(s){
  for(const [id,p] of Object.entries(botFunds())){s.players[id].balance=p.balance;s.players[id].net=p.net}
  s.players.hero.balance=ownerBalance()
  s.players.hero.net=ownerNet()
  return s
}
function recordFunds(scope,id,balance){
  db.prepare(`INSERT INTO robot_fund_points SELECT ?,?,coalesce(max(sample)+1,0),?
    FROM robot_fund_points WHERE scope=? AND bot=?`).run(scope,id,balance,scope,id)
}
export function botFundProfile(id,scope,room=0){
  const summary=db.prepare(`SELECT max(sample) AS samples,min(CASE WHEN sample=0 THEN balance END) AS opening
    FROM robot_fund_points WHERE scope=? AND bot=?`).get(scope,id)
  const balance=db.prepare('SELECT balance FROM robot_fund_points WHERE scope=? AND bot=? ORDER BY sample DESC LIMIT 1').get(scope,id).balance
  // 曲线只展示最近 3000 手的走势（积累几万手后全程曲线读不出近期变化）；
  // 累计盈亏统计不受影响——标题取 points 末点 balance（全历史净值），卡片取 book.net。
  const WINDOW=3000
  const from=Math.max(0,(summary.samples??0)-WINDOW+1)
  const size=Math.max(1,Math.ceil((summary.samples-from+1)/120))
  const points=scope==='lobby'?db.prepare(`SELECT sample AS hand,balance,balance-? AS profit
    FROM robot_fund_points WHERE scope='lobby' AND bot=? AND sample>=? ORDER BY sample`).all(summary.opening,id,from):db.prepare(`WITH ranked AS (
    SELECT sample AS hand,balance,
      row_number() OVER (PARTITION BY CAST(sample/? AS INTEGER) ORDER BY balance,sample) AS low,
      row_number() OVER (PARTITION BY CAST(sample/? AS INTEGER) ORDER BY balance DESC,sample DESC) AS high
    FROM robot_fund_points WHERE scope=? AND bot=? AND sample>=?
  ) SELECT hand,balance,balance-? AS profit FROM ranked WHERE low=1 OR high=1 OR hand IN (?,?) ORDER BY hand`)
    .all(size,size,scope,id,from,summary.opening,summary.samples)
  // Both curves store the cumulative total, so the headline balance comes from the
  // bankroll table instead.
  const book=scope==='lobby'?lobbyBotFunds()[id]:botFunds()[id]
  return {id,series:'net',player:{balance:book?.balance??balance,profit:book?.net??balance-summary.opening},stats:playerStats(scope==='lobby'?'lobby-bot':'private',room,id),points,...(from>0?{windowHands:WINDOW}:{})}
}
export function beginLobbyStackPeriod(id,balance){
  db.prepare(`INSERT INTO lobby_bot_stack_points SELECT ?,coalesce(max(period)+1,1),0,?
    FROM lobby_bot_stack_points WHERE bot=?`).run(id,balance,id)
}
export function recordLobbyStack(id,balance){
  db.prepare(`INSERT INTO lobby_bot_stack_points
    SELECT bot,period,sample+1,? FROM lobby_bot_stack_points
    WHERE bot=? ORDER BY period DESC,sample DESC LIMIT 1`).run(balance,id)
}
const latestLobbyStackOpening=db.prepare(`SELECT balance FROM lobby_bot_stack_points
  WHERE bot=? AND sample=0 AND period=(SELECT max(period) FROM lobby_bot_stack_points WHERE bot=?)`)
export function lobbyStackProfit(id,balance){
  const opening=latestLobbyStackOpening.get(id,id)?.balance
  return opening===undefined?0:balance-opening
}
export function lobbyStackProfile(id,period){
  const periods=db.prepare(`SELECT period,balance AS opening FROM lobby_bot_stack_points
    WHERE bot=? AND sample=0 ORDER BY period DESC`).all(id)
  const current=period===undefined?periods[0]:periods.find(entry=>entry.period===period)
  if(period!==undefined&&!current)throw Error('这次买入记录已不可用')
  if(!current)return {periods,period:null,opening:chipRules().buyIn,points:[]}
  const points=db.prepare(`SELECT sample AS hand,balance,balance-? AS profit FROM lobby_bot_stack_points
    WHERE bot=? AND period=? ORDER BY sample`).all(current.opening,id,current.period)
  return {...current,periods,points}
}
export function settleLobbyBots(g){
  const settle=db.prepare('UPDATE lobby_bot_bankroll SET balance=balance+?,net=net+? WHERE bot=? RETURNING net')
  for(const [i,id] of g.ids.entries())if(bots.includes(id)){
    const delta=g.stacks[i]-g.initial[i]
    // The curve stores the cumulative total, the only figure that survives a seat
    // buying in again with nothing left.
    const {net}=settle.get(delta,delta,id)
    recordFunds('lobby',id,net)
    recordLobbyStack(id,g.stacks[i])
    recordStats('lobby-bot',0,id,g,i)
  }
}
export function resetLobbyBotFunds(){
  db.prepare('UPDATE lobby_bot_bankroll SET balance=?,net=0').run(RESET_FUNDS)
  db.exec(`DELETE FROM robot_fund_points WHERE scope='lobby';
    INSERT INTO robot_fund_points SELECT 'lobby',bot,0,0 FROM lobby_bot_bankroll;
    DELETE FROM lobby_bot_stack_points;
    DELETE FROM poker_stats WHERE scope='lobby-bot' AND room=0;`)
}
export function resetLobbyBotBalance(id){
  if(!bots.includes(id))throw Error('机器人无效')
  db.prepare('UPDATE lobby_bot_bankroll SET balance=? WHERE bot=?').run(RESET_FUNDS,id)
  recordFunds('lobby',id,lobbyBotNet(id))
}
export function reserveBots(key,g){
  for(const [i,id] of g.ids.entries())if(bots.includes(id)){
    const amount=g.initial[i]
    if(amount<=0)continue
    db.prepare('INSERT INTO bot_reservations VALUES(?,?,?)').run(key,id,amount)
  }
}
export function settleBots(key,g){
  const reserved=db.prepare('SELECT bot,amount FROM bot_reservations WHERE table_key=?').all(key)
  for(const {bot,amount} of reserved){
    const i=g.ids.indexOf(bot)
    if(i<0||amount!==g.initial[i])throw Error('机器人资金预留不一致')
    const delta=g.stacks[i]-amount
    const {net}=db.prepare('UPDATE bot_bankroll SET balance=balance+?,net=net+? WHERE bot=? RETURNING net').get(delta,delta,bot)
    recordFunds('private',bot,net)
  }
  db.prepare('DELETE FROM bot_reservations WHERE table_key=?').run(key)
}
export function setBotFunds(id,amount){
  const p=botFunds()[id];if(!p)throw Error('机器人不存在')
  if(p.committed)throw Error('该机器人正在私人桌对局，请等本手结束后调整资金')
  db.prepare('UPDATE bot_bankroll SET balance=? WHERE bot=?').run(amount,id)
  recordFunds('private',id,p.net)
}
export function resetBotFunds(id){
  const funds=botFunds()[id]
  if(RESET_FUNDS<funds.committed)throw Error('已预留资金超过重置额度，请等本手结束')
  db.prepare('UPDATE bot_bankroll SET balance=?,net=0 WHERE bot=?').run(RESET_FUNDS,id)
  db.prepare("DELETE FROM robot_fund_points WHERE scope='private' AND bot=?").run(id)
  recordFunds('private',id,0)
}
export function openRoom(secret) {
  if(db.prepare('SELECT count(*) AS n FROM rooms WHERE archived=0').get().n>=PRIVATE_LIMIT)throw Error('只允许一张私人桌，请进入现有私人桌')
  const s=syncFunds(initial())
  const id=db.prepare('UPDATE room_sequence SET last=last+1 WHERE id=1 RETURNING last').get().last
  db.prepare('INSERT INTO rooms(id,token,version,state) VALUES(?,?,0,?)').run(id,digest(secret),JSON.stringify(s))
  db.prepare('INSERT INTO audit(room,version,kind,data) VALUES(?,0,?,?)').run(id,'open',JSON.stringify(s))
  for(const player of Object.keys(profiles)) capital(id,s,player,'opening',s.players[player].balance)
  return id
}
export function capital(room,s,id,kind,amount) {
  const p=s.players[id]
  db.prepare('INSERT INTO capital(room,hand,player,epoch,kind,amount,balance) VALUES(?,?,?,?,?,?,?)').run(room,s.hand,id,p.epoch,kind,amount,p.balance)
}
export function rowByToken(value) {
  if(!value)return null
  const hash=digest(value)
  return db.prepare('SELECT id,version,state,due FROM rooms WHERE archived=0 AND (token=? OR id=(SELECT room FROM devices WHERE token=?))').get(hash,hash)
}
export function save(row,s,kind,data,due) {
  const v=row.version+1
  db.prepare('UPDATE rooms SET version=?,due=?,state=? WHERE id=?').run(v,due,JSON.stringify(s),row.id)
  db.prepare('INSERT INTO audit(room,version,kind,data) VALUES(?,?,?,?)').run(row.id,v,kind,JSON.stringify(data))
  return v
}
export function journal(room,s) {
  const g=s.game
  if(!g.result)return
  if(archiveWorthy(g,chipRules().archiveThreshold)){
    const {ids,initial,bb,sb,button,watch,board,hole,events,result,hand,stacks,fold}=g
    const replay={ids,initial,bb,sb,button,watch,board,hole,events,result,hand,stacks,fold}
    db.prepare('INSERT INTO hands VALUES(?,?,?)').run(room,g.hand,JSON.stringify(replay))
    const add=db.prepare('INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?)')
    g.events.forEach((e,seq)=>add.run(room,g.hand,seq,g.ids[e.seat],e.action,e.amount,e.street,JSON.stringify(e)))
  }
  opponentMemory.settle(privateKey(room),0,g,privateParticipants(g))
  settleBots(privateKey(room),g)
  const shared=botFunds()
  const point=db.prepare('INSERT INTO points VALUES(?,?,?,?,?,?,?)')
  g.ids.forEach((id,i)=>{
    recordStats('private',room,id,g,i)
    const p=s.players[id],delta=g.stacks[i]-g.initial[i]
    p.balance=bots.includes(id)?shared[id].balance:settleOwner(delta); p.profit+=delta; p.netBB+=delta/g.bb
    if(id==='hero')recordStats('lobby-human',0,PRIVATE_PLAYER_ID,g,i)
    p.hands++; p.vpip+=Number(g.vpip[i]); p.pfr+=Number(g.pfr[i])
    point.run(room,id,p.epoch,g.hand,p.balance,p.profit,g.bb)
  })
}

export function finishedHand(room,hand) {
  const row=db.prepare(`SELECT h.data,b.hand IS NOT NULL AS marked FROM hands h
    LEFT JOIN bookmarks b ON b.room=h.room AND b.hand=h.hand WHERE h.room=? AND h.hand=?`).get(room,hand)
  return row && {game:JSON.parse(row.data),marked:Boolean(row.marked)}
}
export function listHands(room,{before,player,starred}) {
  const limit=replayPageSize
  const rows=db.prepare(`SELECT h.data,b.hand IS NOT NULL AS marked FROM hands h
    LEFT JOIN bookmarks b ON b.room=h.room AND b.hand=h.hand
    WHERE h.room=? AND h.hand<?
      AND (?=0 OR b.hand IS NOT NULL)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(h.data,'$.ids') WHERE value=?))
    ORDER BY h.hand DESC LIMIT ?`).all(room,before,Number(starred),player,player,limit+1)
  return {
    hands:rows.slice(0,limit).map(row=>{
      const game=JSON.parse(row.data)
      const seat=game.ids.indexOf(player ?? 'hero')
      const winners=[...new Set(game.result.pots.filter(p=>!p.refund).flatMap(p=>p.winners))].map(i=>game.ids[i])
      return {hand:game.hand,seats:game.ids.length,watch:game.watch,marked:Boolean(row.marked),winners,
        delta:seat<0?null:game.stacks[seat]-game.initial[seat]}
    }),
    nextBefore:rows.length>limit?JSON.parse(rows[limit-1].data).hand:null,
  }
}

export function markHand(room,hand,marked) {
  if(marked) db.prepare('INSERT OR IGNORE INTO bookmarks VALUES(?,?)').run(room,hand)
  else db.prepare('DELETE FROM bookmarks WHERE room=? AND hand=?').run(room,hand)
}
export function curve(room,id,p) {
  // Select chronological min/max points for at most 120 chart buckets.
  const span=db.prepare('SELECT MIN(hand) AS first, MAX(hand) AS last FROM points WHERE room=? AND player=? AND epoch=?').get(room,id,p.epoch)
  const seed=db.prepare("SELECT hand,balance FROM capital WHERE room=? AND player=? AND epoch=? AND kind IN ('opening','reset') ORDER BY id LIMIT 1").get(room,id,p.epoch)
  const first={hand:seed.hand,profit:0,balance:seed.balance}
  if(span.first===null) return first.balance===p.balance?[first]:[first,{hand:seed.hand,profit:0,balance:p.balance}]
  const size=Math.max(1,Math.ceil((span.last-span.first+1)/120))
  const points=db.prepare(`WITH samples AS (
    SELECT hand,balance,profit,CAST((hand-?)/? AS INTEGER) AS bucket FROM points WHERE room=? AND player=? AND epoch=?
  ), ranked AS (
    SELECT *,row_number() OVER(PARTITION BY bucket ORDER BY profit,hand) AS lo,
    row_number() OVER(PARTITION BY bucket ORDER BY profit DESC,hand DESC) AS hi FROM samples
  ) SELECT hand,profit,balance FROM ranked WHERE lo=1 OR hi=1 OR hand=? OR hand=? ORDER BY hand`).all(span.first,size,room,id,p.epoch,span.first,span.last)
  const adjustments=db.prepare("SELECT hand,balance FROM capital WHERE room=? AND player=? AND epoch=? AND kind='adjust' ORDER BY id").all(room,id,p.epoch)
  const history=[first,...points]
  for(const a of adjustments) {
    const before=db.prepare('SELECT profit FROM points WHERE room=? AND player=? AND epoch=? AND hand<=? ORDER BY hand DESC LIMIT 1').get(room,id,p.epoch,a.hand)
    history.push({...a,profit:before?.profit||0})
  }
  return history.sort((a,b)=>a.hand-b.hand)
}


export function roomList(current) {
  const rows=db.prepare(`SELECT r.id,r.state,r.due,
    (SELECT min(at) FROM audit WHERE room=r.id) AS created,
    (SELECT max(at) FROM audit WHERE room=r.id) AS updated,
    (SELECT count(*) FROM devices WHERE room=r.id)+1 AS devices,
    (SELECT count(DISTINCT hand) FROM points WHERE room=r.id) AS completed
    FROM rooms r WHERE r.archived=0 ORDER BY r.id`).all()
  return {count:rows.length,limit:PRIVATE_LIMIT,archived:db.prepare('SELECT count(*) n FROM rooms WHERE archived=1').get().n,rooms:rows.map(r=>{
    const s=JSON.parse(r.state)
    return {id:r.id,number:PRIVATE_TABLE_NUMBER,current:r.id===current,created:r.created,updated:r.updated,completed:r.completed,seats:s.settings.seats,watch:s.settings.watch,running:s.running,active:!!s.game&&!s.game.result}
  })}
}
export function resetPrivatePlayerData(row) {
  const previous=JSON.parse(row.state), state=syncFunds(initial())
  state.settings=previous.settings
  state.cfgVersion=(previous.cfgVersion??0)+1
  for(const table of ['bookmarks','ledger','points','capital','hands','audit']){
    db.prepare('DELETE FROM '+table+' WHERE room=?').run(row.id)
  }
  db.prepare("DELETE FROM poker_stats WHERE scope='private' AND room=?").run(row.id)
  db.prepare('DELETE FROM bot_reservations WHERE table_key=?').run(privateKey(row.id))
  // Retire old model usage without reusing IDs or reopening the provider's daily quota.
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='model_calls'").get())
    db.prepare('UPDATE model_calls SET room=-room WHERE room=?').run(row.id)
  opponentMemory.removeTable(privateKey(row.id))
  for(const player of Object.keys(state.players))capital(row.id,state,player,'opening',state.players[player].balance)
  save(row,state,'reset-owner',{},null)
}

export function removeRoom(id) {
  if(!db.prepare('SELECT 1 FROM rooms WHERE id=? AND archived=0').get(id))throw Error('私人桌不存在或已删除')
  // Child bookmarks reference hands; remove all dependent data first.
  for(const table of ['bookmarks','devices','cloudflare_credentials','model_calls','ledger','points','capital','hands','audit'])
    db.prepare('DELETE FROM '+table+' WHERE room=?').run(id)
  db.prepare("DELETE FROM poker_stats WHERE scope='private' AND room=?").run(id)
  db.prepare('DELETE FROM bot_reservations WHERE table_key=?').run(privateKey(id))
  opponentMemory.removeTable(privateKey(id))
  db.prepare('DELETE FROM rooms WHERE id=?').run(id)
}
