import http from 'node:http';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {timingSafeEqual} from 'node:crypto';
import {config,log} from './config.mjs';
import {openDb,seed,revision,one,activity,increment,meta} from './db.mjs';
import {HttpError,ingest,registerDevice,createRule,toggleRule,transition,retryFailed,snapshot,incidentDetails} from './domain.mjs';
import {startWorker} from './processor.mjs';
import {createDemo} from './demo.mjs';
export function createServer(cfg=config()){
  if(!cfg.demo&&(!cfg.operatorToken||!cfg.deviceToken))throw Error('Production (DEMO_MODE=false) requires OPERATOR_TOKEN and DEVICE_TOKEN');
  if((cfg.operatorToken||cfg.deviceToken)&&(!cfg.operatorToken||!cfg.deviceToken||cfg.operatorToken===cfg.deviceToken))throw Error('Set distinct operator and device tokens together');
  const db=openDb(cfg.dbPath);if(cfg.demo)seed(db);
  const demo=createDemo(db,cfg);
  const stopWorker=cfg.embedded?startWorker(db,cfg):async()=>{};
  const clients=new Set();
  const files=new Map([['/',['index.html','text/html; charset=utf-8']],['/app.js',['app.js','text/javascript; charset=utf-8']],['/style.css',['style.css','text/css; charset=utf-8']],['/favicon.svg',['favicon.svg','image/svg+xml']],['/docs/openapi.json',['../docs/openapi.json','application/json']]]);
  function equal(a,b){const aa=Buffer.from(a),bb=Buffer.from(b);return aa.length===bb.length&&timingSafeEqual(aa,bb);}
  function authorized(req,token,operator=false){
    if(!token)return true;
    const header=req.headers.authorization||'';
    if(header.startsWith('Bearer ')&&equal(header.slice(7),token))return true;
    // Browser prompts for Basic auth; username is ops, password is operator token.
    if(operator&&header.startsWith('Basic ')){
      const credentials=Buffer.from(header.slice(6),'base64').toString();
      return equal(credentials,'ops:'+token);
    }
    return false;
  }
  const json=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
  async function body(req){
    if(!String(req.headers['content-type']||'').startsWith('application/json'))throw new HttpError(415,'Content-Type must be application/json');
    let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size<=1024*1024)chunks.push(chunk);}
    if(size>1024*1024)throw new HttpError(413,'Request body exceeds 1 MiB');
    try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new HttpError(400,'Malformed JSON');}
  }
  const server=http.createServer(async(req,res)=>{
    const started=Date.now();
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'");
    let pathname;
    try{
      const url=new URL(req.url,'http://localhost');pathname=url.pathname;const method=req.method;
      if(method==='GET'&&(pathname==='/healthz'||pathname==='/api/health')){
        const heartbeat=Number(meta(db,'worker_heartbeat')),workerHealthy=Date.now()-heartbeat<10000;
        const pending=one(db,"SELECT COUNT(*) AS n, MIN(received_at) AS oldest FROM events WHERE state='PENDING'");
        return json(res,200,{status:'ok',database:'ok',worker:workerHealthy?'healthy':'stale',pending:pending.n,oldestPendingAgeMs:pending.oldest?Date.now()-pending.oldest:0,workerHeartbeat:heartbeat});
      }
      if(method==='GET'&&pathname==='/readyz'){
        const heartbeat=Number(meta(db,'worker_heartbeat')),ready=Date.now()-heartbeat<10000;
        return json(res,ready?200:503,{ready,database:'ok',worker:ready?'healthy':'stale'});
      }
      const deviceRoute=method==='POST'&&pathname==='/api/events';
      if(!authorized(req,deviceRoute?cfg.deviceToken:cfg.operatorToken,!deviceRoute)){
        if(!deviceRoute)res.setHeader('WWW-Authenticate','Basic realm="OpsPulse"');
        throw new HttpError(401,'Unauthorized');
      }
      // Same-origin browser writes only (scripts/CLI without Origin are allowed).
      if(!['GET','HEAD'].includes(method)&&req.headers.origin){
        let origin;try{origin=new URL(req.headers.origin);}catch{throw new HttpError(403,'Origin not allowed');}
        if(origin.host!==req.headers.host&&!((req.headers['x-forwarded-host']===origin.host)&&process.env.TRUST_PROXY==='true'))throw new HttpError(403,'Origin not allowed');
      }
      if(method==='GET'&&files.has(pathname)){
        const [filename,mime]=files.get(pathname);
        const data=readFileSync(fileURLToPath(new URL('../public/'+filename,import.meta.url)));
        res.writeHead(200,{'Content-Type':mime,'Cache-Control':'no-cache'});return res.end(data);
      }
      if(method==='GET'&&pathname==='/api/stream'){
        if(clients.size>=100)throw new HttpError(503,'Too many stream clients');
        res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform','Connection':'keep-alive','X-Accel-Buffering':'no'});
        res.write('retry: 1500\n\nevent: revision\ndata: '+revision(db)+'\n\n');
        clients.add(res);res.on('close',()=>clients.delete(res));return;
      }
      if(method==='GET'&&pathname==='/api/snapshot')return json(res,200,{...snapshot(db),demo:demo.state()});
      if(method==='POST'&&pathname==='/api/events'){
        const data=await body(req);return json(res,202,ingest(db,data,{maxBacklog:cfg.maxBacklog}));
      }
      if(method==='POST'&&pathname==='/api/devices')return json(res,201,registerDevice(db,await body(req)));
      if(method==='POST'&&pathname==='/api/rules')return json(res,201,createRule(db,await body(req)));
      let m=pathname.match(/^\/api\/rules\/([^/]+)$/);
      if(method==='PATCH'&&m)return json(res,200,toggleRule(db,m[1],(await body(req))?.enabled));
      m=pathname.match(/^\/api\/incidents\/([^/]+)$/);
      if(method==='GET'&&m)return json(res,200,incidentDetails(db,m[1]));
      if(method==='PATCH'&&m){const data=await body(req);return json(res,200,transition(db,m[1],data?.status,data?.note??''));}
      m=pathname.match(/^\/api\/(events|notifications)\/([^/]+)\/retry$/);
      if(method==='POST'&&m)return json(res,200,retryFailed(db,m[1],m[2]));
      if(method==='POST'&&pathname==='/api/demo'){const data=await body(req);return json(res,200,demo.command(data?.action,data?.deviceId));}
      throw new HttpError(404,'Not found');
    }catch(e){
      const status=e.status||500;
      if(pathname==='/api/events'&&status>=400){try{increment(db,'rejected');activity(db,'error','Rejected ingestion: HTTP '+status);}catch{}}
      if(status===429||status===503)res.setHeader('Retry-After','2');
      log(status>=500?'error':'warn','request_failed',{path:pathname,status,error:e.message});
      if(!res.headersSent)json(res,status,{error:status>=500?'Service temporarily unavailable':e.message});else res.end();
    }finally{if(pathname!=='/api/stream'&&pathname!=='/api/snapshot')log('info','request',{method:req.method,path:pathname,status:res.statusCode,durationMs:Date.now()-started});}
  });
  let last=-1,beat=0;
  const streamTimer=setInterval(()=>{
    try{
      const rev=revision(db);beat++;
      // Heartbeat also refreshes device statuses and time-based stats when no events arrive.
      if(last!==rev||beat%5===0){
        for(const client of clients){if(!client.write('event: revision\ndata: '+rev+'\n\n'))client.destroy();}
        last=rev;
      }
    }catch(e){log('error','stream_failed',{error:e.message});}
  },1000);
  let closing=false;
  async function close(){if(closing)return;closing=true;clearInterval(streamTimer);demo.close();for(const client of clients)client.end();await new Promise(resolve=>server.close(resolve));await stopWorker();db.close();}
  server.requestTimeout=15000;server.headersTimeout=10000;
  return {server,db,demo,close};
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
  const cfg=config(),app=createServer(cfg);
  app.server.listen(cfg.port,cfg.host,()=>{
    log('info','server_started',{url:'http://'+cfg.host+':'+cfg.port,demo:cfg.demo,embeddedWorker:cfg.embedded});
  });
  const shutdown=async()=>{await app.close();process.exit(0);};
  process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
}
