import { valid, visible } from './poker.mjs'
import { profiles, timedLocalMove, decisionTendencies } from './bot-strategies.mjs'

export const cloudProviders = ['cloudflare','openai']
export function providers(cloudflare=null) {
  return {
    cloudflare:Boolean(cloudflare||(process.env.CF_ACCOUNT_ID && process.env.CF_API_TOKEN)),
    openai:Boolean(process.env.OPENAI_API_KEY),
  }
}

export class ModelError extends Error {
  constructor(reason,usage=null) {
    super(reason)
    this.reason=reason
    this.usage=usage
  }
}

function tokenUsage(value) {
  const count=n=>Number.isSafeInteger(n)&&n>=0?n:0
  return {input:count(value?.prompt_tokens??value?.input_tokens),
    output:count(value?.completion_tokens??value?.output_tokens)}
}

const cloudflareErrors={
  3007:'timeout',3036:'cloud_quota',3040:'capacity',3042:'model',5007:'model',
  5018:'model_access',5028:'model',5035:'paid_model',
}
const httpErrors={401:'authorization',403:'authorization',404:'model',408:'timeout',410:'model',429:'rate_limit'}
const transportReason=error=>['TimeoutError','AbortError'].includes(error.name)?'timeout':'network'

export async function cloudMove({provider,model,timeout},input,legal,cloudflare) {
  if(!providers(cloudflare)[provider])throw new ModelError('credentials')
  const instruction='Play the specified seat in no-limit Texas Holdem. Return only one JSON object with keys "action" and "to". '+
    'Copy an action exactly from these allowed values: '+JSON.stringify(legal.actions)+'. '+
    'Use "raise" for opening bets as well as raises. For "raise", set "to" to the total street bet as an integer '+
    'multiple of legal.step between legal.min and legal.max, or to legal.max. For other actions, set "to" to 0.'
  const prompt=JSON.stringify(input)
  let url, body, key
  if(provider==='cloudflare') {
    url='https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(cloudflare?.accountId??process.env.CF_ACCOUNT_ID)+'/ai/run/'+model.split('/').map(part=>encodeURIComponent(part).replace(/^%40/,'@')).join('/')
    key=cloudflare?.token??process.env.CF_API_TOKEN
    body={messages:[{role:'system',content:instruction},{role:'user',content:prompt}],max_tokens:128,temperature:0.1,stream:false}
    if(['@cf/meta/llama-3.3-70b-instruct-fp8-fast','@cf/meta/llama-3.1-8b-instruct','@cf/meta/llama-3-8b-instruct','@hf/nousresearch/hermes-2-pro-mistral-7b'].includes(model)){
      const schema={type:'object',properties:{action:{type:'string',enum:legal.actions},to:{type:'integer'}},required:['action','to']}
      body.response_format={type:'json_schema',json_schema:schema}
    }
    if(model==='@cf/deepseek-ai/deepseek-v4.1-flash-1017')body.reasoning_effort='none'
    if(['@cf/openai/gpt-oss-20b','@cf/openai/gpt-oss-120b','@cf/qwen/qwen3.8-27b'].includes(model)){body.reasoning_effort='low';delete body.max_tokens;body.max_completion_tokens=768}
  }else{
    url='https://api.openai.com/v1/responses'
    key=process.env.OPENAI_API_KEY
    body={model,instructions:instruction,input:prompt,store:false,text:{format:{type:'json_object'}},max_output_tokens:512}
  }
  let response
  try {
    response=await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(timeout*1000)})
  }catch(error){throw new ModelError(transportReason(error))}
  let json
  try{json=await response.json()}catch(error){
    if(!(error instanceof SyntaxError))throw new ModelError(transportReason(error))
  }
  if(!response.ok||json?.success===false){
    const code=json?.errors?.[0]?.code??json?.error?.code
    const error=new ModelError((provider==='cloudflare'&&cloudflareErrors[Number(code)])||httpErrors[response.status]||'upstream')
    error.detail={http:response.status,code:typeof code==='number'||/^[0-9]{1,10}$/.test(String(code))?String(code):null}
    throw error
  }
  const usage=tokenUsage(json?.result?.usage??json?.usage)
  const choice=json?.choices?.[0]??json?.result?.choices?.[0]
  const output=provider==='cloudflare'?(json?.result?.response??choice?.message?.content??json?.result?.choices?.[0]?.message?.content):
    json?.output?.flatMap(x=>x.content||[]).find(x=>x.type==='output_text')?.text
  let move
  if(output&&typeof output==='object'&&!Array.isArray(output))move=output
  else {
    if(typeof output!=='string'||!output.trim())throw new ModelError(choice?.finish_reason==='length'?'output_limit':'empty_output',usage)
    const text=output.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1')
    try{move=JSON.parse(text)}catch{throw new ModelError(choice?.finish_reason==='length'?'output_limit':'invalid_move',usage)}
  }
  if(typeof move?.action==='string'){
    move.action=move.action.trim().toLowerCase()
    if(move.action==='bet'&&legal.call===0)move.action='raise'
  }
  if(!valid(legal,move))throw new ModelError('invalid_move',usage)
  return {move:{action:move.action,to:move.action==='raise'?move.to:0},usage}
}

export async function botMove(game,run=(_context,call)=>call(),table='private',profile,players) {
  const seat=game.turn,id=game.ids[seat],state=visible(game,seat)
  let strategy
  const local=()=>timedLocalMove(game,state,Math.random,{table,profile,players,record:details=>{strategy=details}})
  if(id!=='owl'||game.provider==='local')return {move:local(),source:'local',strategy}
  const {legal}=state
  const input={seat,style:state.strategies?.[id]?.style??profiles[id].style,cards:state.hole[seat],players:state.ids,button:state.button,
    stacks:state.stacks,bets:state.bets,folded:state.fold,board:state.board,pot:state.pot,
    actions:state.events.slice(-35).map(({seat,action,amount,to,street})=>({seat,action,amount,to,street})),legal}
  const tendencies=decisionTendencies(state,id)
  if(tendencies) {
    input.tendencies=Object.fromEntries(state.ids.filter(name=>name!==id&&tendencies[name]).map(name=>{
      const report=tendencies[name]
      const result={hands:report.hands,vpip:Math.round(report.vpip*100)}
      if(report.foldToRaise!==undefined)result.foldToRaise=Math.round(report.foldToRaise*100)
      return [name,result]
    }))
  }
  try{
    const {move}=await run(game,credentials=>cloudMove(game,input,legal,credentials))
    return {move,source:game.provider}
  }catch(error){
    return {move:local(),source:'fallback',reason:error.reason||'upstream',strategy}
  }
}

export function probeModel(options,credentials) {
  const legal={actions:['check','raise'],call:0,min:20,max:100,step:10}
  const input={seat:0,style:profiles.owl.style,cards:['As','Ks'],players:['owl','opponent'],button:1,
    stacks:[100,100],bets:[0,0],folded:[false,false],board:['Qs','Js','Ts'],pot:40,actions:[],legal}
  return cloudMove(options,input,legal,credentials)
}
