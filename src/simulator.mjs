import {readFileSync,writeFileSync,renameSync,mkdirSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {makeEvent} from './demo.mjs';
import {log} from './config.mjs';

const {values}=parseArgs({options:{url:{type:'string',default:process.env.SIM_URL||'http://localhost:8080'},device:{type:'string',default:'sensor-01'},interval:{type:'string',default:'2'},offline:{type:'string',default:'35'},'disconnect-after':{type:'string',default:'10'},spool:{type:'string'},duration:{type:'string',default:'0'},help:{type:'boolean'}}});
if(values.help){console.log('npm run simulate -- --url http://localhost:8080 --device sensor-01 --interval 2 --disconnect-after 10 --offline 35 --duration 70');process.exit();}
const seconds=(key,min,max)=>{const n=Number(values[key]);if(!Number.isFinite(n)||n<min||n>max)throw Error('Invalid --'+key);return n*1000;};
if(!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(values.device))throw Error('Invalid device identifier');
const interval=seconds('interval',.05,300),offline=seconds('offline',0,86400),disconnectAfter=seconds('disconnect-after',0,86400),duration=seconds('duration',0,86400);
const url=new URL(values.url),spool=resolve(values.spool||'data/simulator-'+values.device+'.json');
if(!['http:','https:'].includes(url.protocol))throw Error('HTTP(S) URL required');
mkdirSync(dirname(spool),{recursive:true});
let buffer=[];
try{buffer=JSON.parse(readFileSync(spool,'utf8'));if(!Array.isArray(buffer))throw Error('Invalid spool');}catch(e){if(e.code!=='ENOENT')throw e;}
function persist(){writeFileSync(spool+'.tmp',JSON.stringify(buffer));renameSync(spool+'.tmp',spool);}
let stopping=false,sequence=0,start=Date.now(),last=null;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
process.on('SIGINT',()=>stopping=true);process.on('SIGTERM',()=>stopping=true);
async function flush(){
  while(buffer.length&&!stopping){
    // Reverse each replay batch on purpose; timestamps remain original.
    const batch=buffer.slice(0,100).reverse();
    const response=await fetch(new URL('/api/events',url),{method:'POST',headers:{'content-type':'application/json',...(process.env.DEVICE_TOKEN?{authorization:'Bearer '+process.env.DEVICE_TOKEN}:{})},body:JSON.stringify(batch),signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw Error('HTTP '+response.status+': '+await response.text());
    const result=await response.json();buffer.splice(0,batch.length);persist();
    log('info','replayed',{...result,remaining:buffer.length});
  }
}
log('info','simulator_started',{device:values.device,spool,offlineAfterMs:disconnectAfter,offlineDurationMs:offline});
while(!stopping&&(!duration||Date.now()-start<duration)){
  const elapsed=Date.now()-start,disconnected=elapsed>=disconnectAfter&&elapsed<disconnectAfter+offline;
  if(buffer.length<5000){
    const event=makeEvent(values.device,{hot:sequence%9===4,fault:sequence%17===5});
    buffer.push(event);if(last&&sequence%10===7)buffer.push(last);last=event;sequence++;persist();
  }else log('warn','spool_capacity_reached',{buffered:buffer.length});
  if(disconnected)log('info','offline_buffering',{buffered:buffer.length});
  else try{await flush();}catch(e){log('warn','delivery_failed_buffer_retained',{error:e.message,buffered:buffer.length});}
  await sleep(interval);
}
persist();log('info','simulator_stopped',{buffered:buffer.length});
