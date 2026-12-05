import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parentPort,workerData } from 'node:worker_threads'

const {readiness}=workerData
const venv=fileURLToPath(new URL(process.platform==='win32'?'./.venv/Scripts/python.exe':'./.venv/bin/python3',import.meta.url))
const python=process.env.METACAP_PYTHON||(existsSync(venv)?venv:process.platform==='win32'?'python':'python3')
const bridge=fileURLToPath(new URL('./bridge.py',import.meta.url))
const codes={fold:1,check:2,call:3,raise:4,all_in:5}
let pending, child, retry

function finish(shared,result,code=0){
  const flags=new Int32Array(shared,0,2)
  if(Atomics.load(flags,0)!==0)return
  new DataView(shared).setFloat64(8,result?.amount??NaN,true)
  Atomics.store(flags,1,codes[result?.action]??code)
  Atomics.compareExchange(flags,0,0,1)
  Atomics.notify(flags,0)
}

function clear(result){
  if(!pending)return
  clearTimeout(pending.timer)
  finish(pending.shared,result)
  pending=undefined
}

function launch() {
  const proc=spawn(python,['-B','-u',bridge],{windowsHide:true,stdio:['pipe','pipe','inherit']})
  child=proc
  function stop(){
    if(child!==proc)return
    child=undefined
    Atomics.store(readiness,0,0)
    clear()
    proc.kill()
    retry=setTimeout(launch,10_000)
  }
  proc.on('error',stop)
  proc.on('exit',stop)
  proc.stdin.on('error',stop)
  createInterface({input:proc.stdout}).on('line',line=>{
    if(child!==proc)return
    try{
      const message=JSON.parse(line)
      if(message.ready)Atomics.store(readiness,0,1)
      else clear(message)
    }catch{stop()}
  })
}

launch()
parentPort.on('message',({request,shared})=>{
  if(!child||pending||Atomics.load(readiness,0)!==1){
    finish(shared,null,pending?-1:-2)
    return
  }
  const proc=child
  pending={shared,timer:setTimeout(()=>{
    if(child===proc)proc.kill()
  },300)}
  child.stdin.write(JSON.stringify(request)+'\n')
})
parentPort.on('close',()=>{
  clearTimeout(retry)
  if(child)child.kill()
})
