import { atomic, db } from './storage.mjs'
import { ModelError, providers } from './opponents.mjs'
import { cloudflareSaved,readCloudflareCredentials } from './cloudflare-credentials.mjs'

db.exec(`
CREATE TABLE IF NOT EXISTS model_calls (
  id INTEGER PRIMARY KEY, room INTEGER NOT NULL, hand INTEGER, provider TEXT NOT NULL,
  model TEXT NOT NULL, started INTEGER NOT NULL, outcome TEXT NOT NULL,
  elapsed INTEGER, input_tokens INTEGER, output_tokens INTEGER
);
CREATE INDEX IF NOT EXISTS model_calls_day ON model_calls(provider,started);
CREATE INDEX IF NOT EXISTS model_calls_room_hand ON model_calls(room,hand,provider,started);
CREATE INDEX IF NOT EXISTS model_calls_room_model ON model_calls(room,provider,model,id);
`)

const dayStart=now=>Math.floor(now/86400000)*86400000
function dailyLimit(provider) {
  if(provider==='cloudflare')return null
  const value=Number(process.env.OPENAI_DAILY_LIMIT??200)
  return Number.isSafeInteger(value)&&value>=0?Math.min(10000,value):200
}
function globalCount(provider,today) {
  return db.prepare('SELECT count(*) n FROM model_calls WHERE provider=? AND started>=?').get(provider,today).n
}
function lastResult(room,provider,model){
  return db.prepare(`SELECT outcome,started FROM model_calls WHERE room=? AND provider=? AND model=?
    AND outcome<>'pending' ORDER BY id DESC LIMIT 1`).get(room,provider,model)
}
function serverCredentialsEnabled(){return Boolean(process.env.ARENA_PASSWORD||process.env.POKER_PRIVATE_ROUTE==='1')}
function reachedDailyLimit(provider,today){
  const limit=dailyLimit(provider)
  return limit!==null&&globalCount(provider,today)>=limit
}
export function modelReady(room,{provider,model}) {
  if(provider==='local')return false
  const configured=(provider==='cloudflare'&&cloudflareSaved(room))||providers()[provider]
  const today=dayStart(Date.now())
  return Boolean(configured&&lastResult(room,provider,model)?.outcome==='ok'&&!reachedDailyLimit(provider,today))
}
export function modelStatus(room,provider,now=Date.now()) {
  const today=dayStart(now)
  const overview=db.prepare(`SELECT count(*) AS attempts,
    coalesce(sum(outcome='ok'),0) AS successes,
    coalesce(sum(outcome NOT IN ('ok','pending')),0) AS failures,
    round(avg(elapsed)) AS averageMs,
    coalesce(sum(input_tokens),0) AS inputTokens,
    coalesce(sum(output_tokens),0) AS outputTokens
    FROM model_calls WHERE room=? AND provider=? AND started>=? AND hand IS NOT NULL`).get(room,provider,today)
  const saved=provider==='cloudflare'&&cloudflareSaved(room)
  return {...overview,saved,configured:saved||providers()[provider],protected:saved||serverCredentialsEnabled(),
    dailyLimit:dailyLimit(provider),usedToday:globalCount(provider,today)}
}
export async function runModel(room,context,request) {
  const {provider,model,hand}=context
  let credentials=null
  if(provider==='cloudflare') {
    try{credentials=readCloudflareCredentials(room)}
    catch{throw new ModelError('credentials_unreadable')}
  }
  if(!providers(credentials)[provider])throw new ModelError('credentials')
  if(!credentials&&!serverCredentialsEnabled())throw new ModelError('protection')
  const started=Date.now(),today=dayStart(started)
  if(hand!=null){
    const last=lastResult(room,provider,model)
    if(last?.outcome==='cloud_quota'&&last.started>=today)throw new ModelError('cloud_quota')
    if(['authorization','model','paid_model','model_access'].includes(last?.outcome))throw new ModelError(last.outcome)
  }
  // Reserve before networking so concurrent rooms and restarts share the limit.
  const id=atomic(()=>{
    if(reachedDailyLimit(provider,today))throw new ModelError('daily_limit')
    const runs=db.prepare(`SELECT count(*) n FROM model_calls
      WHERE room=? AND provider=? AND hand IS ? AND started>=?`).get(room,provider,hand??null,hand==null?today:0).n
    if(runs>=(hand==null?20:context.cloudPerHand??2))throw new ModelError(hand==null?'probe_limit':'hand_limit')
    return Number(db.prepare('INSERT INTO model_calls(room,hand,provider,model,started,outcome) VALUES(?,?,?,?,?,?)')
      .run(room,hand??null,provider,model,started,'pending').lastInsertRowid)
  })
  let outcome='ok',usage
  try{
    const result=await request(credentials)
    usage=result.usage
    return result
  }catch(error){
    outcome=error.reason||'upstream'
    usage=error.usage
    throw error
  }finally{
    db.prepare('UPDATE model_calls SET outcome=?,elapsed=?,input_tokens=?,output_tokens=? WHERE id=?')
      .run(outcome,Date.now()-started,usage?.input??null,usage?.output??null,id)
  }
}
