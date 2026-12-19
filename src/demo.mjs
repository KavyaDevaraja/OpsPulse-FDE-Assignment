import {randomUUID} from 'node:crypto';
import {q,activity} from './db.mjs';
import {ingest,HttpError} from './domain.mjs';
import {log} from './config.mjs';
export function makeEvent(deviceId,{fault=false,hot=false,now=Date.now()}={}){
  return {id:randomUUID(),deviceId,timestamp:new Date(now).toISOString(),type:fault?'fault':'temperature',
    payload:fault?{code:'MOTOR_OVERLOAD',message:'Motor load exceeded operating limit'}:{temperature:Number((hot?82+Math.random()*10:25+Math.random()*18).toFixed(1)),unit:'C'}};
}
export function createDemo(db,cfg){
  let running=false,ticks=0,offline=new Set(),buffers=new Map(),lastEvent=null;
  const ids=()=>q(db,"SELECT id FROM devices WHERE id LIKE 'sensor-%' ORDER BY id").map(d=>d.id);
  const state=()=>({enabled:cfg.demo,running,offline:[...offline],buffered:[...buffers].map(([deviceId,events])=>({deviceId,count:events.length})),ticks});
  function send(events){
    if(!events.length)return {accepted:0,duplicates:0};
    const result=ingest(db,events,{maxBacklog:cfg.maxBacklog});lastEvent=events.at(-1);return result;
  }
  function generate(){
    if(!running)return;
    ticks++;
    const events=[];
    for(const [index,deviceId] of ids().entries()){
      const e=makeEvent(deviceId,{hot:index===1&&ticks%7===2,fault:index===2&&ticks%19===3});
      if(offline.has(deviceId)){const buffer=buffers.get(deviceId)||[];if(buffer.length<500)buffer.push(e);buffers.set(deviceId,buffer);}
      else events.push(e);
    }
    try{send(events);}catch(e){log('warn','demo_ingest_failed',{error:e.message});}
  }
  function command(action,deviceId){
    if(!cfg.demo)throw new HttpError(403,'Demo controls are disabled');
    const device=()=>{if(!ids().includes(deviceId))throw new HttpError(404,'Select a simulated device');};
    switch(action){
      case 'start':running=true;generate();break;
      case 'stop':running=false;break;
      case 'disconnect':device();offline.add(deviceId);break;
      case 'reconnect':{
        device();const pending=buffers.get(deviceId)||[];
        while(pending.length){const batch=pending.slice(0,250).reverse();send(batch);pending.splice(0,batch.length);}
        buffers.delete(deviceId);offline.delete(deviceId);send([makeEvent(deviceId)]);break;
      }
      case 'hot':device();send([makeEvent(deviceId,{hot:true})]);break;
      case 'fault':device();send([makeEvent(deviceId,{fault:true})]);break;
      case 'burst':device();send(Array.from({length:100},(_,i)=>makeEvent(deviceId,{now:Date.now()-i*1000,hot:i%20===0})));break;
      case 'duplicate':if(!lastEvent)throw new HttpError(409,'Generate an event first');send([lastEvent]);break;
      default:throw new HttpError(400,'Unknown demo action');
    }
    activity(db,'simulator','Simulator: '+action,deviceId||null);return state();
  }
  const timer=setInterval(generate,3000);
  return {state,command,close:()=>clearInterval(timer)};
}
