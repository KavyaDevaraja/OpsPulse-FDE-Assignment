import {randomUUID} from 'node:crypto';
import {q,one,run,tx,activity,setMeta} from './db.mjs';
import {log} from './config.mjs';
const backoff=attempt=>Math.min(60000,1000*2**Math.min(attempt-1,6));
export function matchRule(rule,event) {
  if(rule.kind==='EVENT_TYPE')return event.type===rule.event_type;
  if(rule.kind==='THRESHOLD')return event.type==='temperature'&&JSON.parse(event.payload).temperature>rule.threshold;
  return false;
}
function trigger(db,rule,device,event,summary,now) {
  const active=one(db,"SELECT * FROM incidents WHERE rule_id=? AND device_id=? AND status IN ('OPEN','ACKNOWLEDGED')",rule.id,device);
  if(active) {
    if(event){
      const inserted=run(db,'INSERT OR IGNORE INTO matches(incident_id,event_id,matched_at) VALUES(?,?,?)',active.id,event.id,now);
      if(inserted.changes)run(db,'UPDATE incidents SET last_matched_at=?,latest_event_id=?,match_count=match_count+1 WHERE id=?',now,event.id,active.id);
    }
    return active.id;
  }
  const id=randomUUID();
  run(db,`INSERT INTO incidents(id,rule_id,device_id,rule_name,severity,status,opened_at,last_matched_at,event_id,latest_event_id,summary)
    VALUES(?,?,?,?,?,'OPEN',?,?,?,?,?)`,id,rule.id,device,rule.name,rule.severity,now,now,event?.id??null,event?.id??null,summary);
  if(event)run(db,'INSERT INTO matches(incident_id,event_id,matched_at) VALUES(?,?,?)',id,event.id,now);
  run(db,'INSERT INTO notifications(id,incident_id,created_at,next_attempt_at) VALUES(?,?,?,?)',randomUUID(),id,now,now);
  activity(db,'incident','Opened '+rule.name+' for '+device,id,now);
  return id;
}
export function processBatch(db,{now=Date.now(),batch=50,maxAttempts=5,beforeCommit}={}) {
  // A single SQLite writer transaction claims, evaluates and commits each event.
  // A crash rolls back all side effects; no externally visible PROCESSING state.
  const ids=q(db,"SELECT id FROM events WHERE state='PENDING' AND next_attempt_at<=? ORDER BY received_at,rowid LIMIT ?",now,batch);
  let processed=0;
  for(const {id} of ids){
    try{
      const did=tx(db,()=>{
        const event=one(db,"SELECT * FROM events WHERE id=? AND state='PENDING' AND next_attempt_at<=?",id,now);
        if(!event)return false;
        const rules=q(db,'SELECT * FROM rules WHERE enabled=1 AND kind!=? AND (device_id IS NULL OR device_id=?)','OFFLINE',event.device_id);
        const matched=rules.filter(r=>matchRule(r,event));
        for(const r of matched){
          const summary=r.kind==='THRESHOLD'?`Temperature ${JSON.parse(event.payload).temperature}°C exceeded ${r.threshold}°C`:`Received event type ${event.type}`;
          trigger(db,r,event.device_id,event,summary,now);
        }
        beforeCommit?.(event);
        run(db,"UPDATE events SET state='PROCESSED',processed_at=?,attempts=attempts+1,error=NULL WHERE id=?",now,id);
        activity(db,'processed',`Processed ${event.type} from ${event.device_id} · ${matched.length} rule(s) matched`,id,now);
        return true;
      });if(did)processed++;
    }catch(error){
      tx(db,()=>{
        const e=one(db,"SELECT attempts FROM events WHERE id=? AND state='PENDING'",id);
        if(!e)return;
        const attempt=e.attempts+1,dead=attempt>=maxAttempts;
        run(db,'UPDATE events SET attempts=?,next_attempt_at=?,state=?,error=? WHERE id=?',attempt,now+backoff(attempt),dead?'DEAD':'PENDING',String(error.message).slice(0,400),id);
        activity(db,'error',`Event ${id}: ${dead?'dead-lettered':'retry scheduled'} (${attempt})`,id,now);
        log('error','event_processing_failed',{eventId:id,attempt,dead,error:error.message});
      });
    }
  }
  return processed;
}
export function checkOffline(db,now=Date.now()) {
  tx(db,()=>{
    const rules=q(db,"SELECT * FROM rules WHERE enabled=1 AND kind='OFFLINE'");
    const devices=q(db,'SELECT * FROM devices');
    for(const r of rules)for(const d of devices){
      if(r.device_id&&r.device_id!==d.id)continue;
      const last=d.last_received_at??d.registered_at;
      if(now-last<r.threshold*1000)continue;
      // One incident for a continuous offline episode, even if operator resolves it early.
      if(one(db,'SELECT id FROM incidents WHERE rule_id=? AND device_id=? AND opened_at>=? LIMIT 1',r.id,d.id,last+r.threshold*1000))continue;
      trigger(db,r,d.id,null,`No accepted events for at least ${r.threshold} seconds`,now);
    }
  });
}
export async function deliverNotification(db,{now=Date.now(),webhook='',maxAttempts=5,fetcher=fetch}={}) {
  const lease=randomUUID();
  const item=tx(db,()=>{
    const n=one(db,"SELECT * FROM notifications WHERE state='PENDING' AND next_attempt_at<=? AND lease_until<=? ORDER BY created_at LIMIT 1",now,now);
    if(!n)return null;
    run(db,'UPDATE notifications SET lease_until=?,lease_token=?,attempts=attempts+1 WHERE id=?',now+30000,lease,n.id);
    const incident=one(db,'SELECT * FROM incidents WHERE id=?',n.incident_id);
    return {...n,attempts:n.attempts+1,incident};
  });
  if(!item)return false;
  let error=null;
  try{
    if(webhook){
      const response=await fetcher(webhook,{method:'POST',headers:{'content-type':'application/json','idempotency-key':item.id},body:JSON.stringify({notificationId:item.id,incident:item.incident}),signal:AbortSignal.timeout(5000),redirect:'error'});
      if(!response.ok)throw Error('Webhook returned HTTP '+response.status);
    }
    log('info','incident_notification',{notificationId:item.id,incidentId:item.incident_id,channel:webhook?'webhook':'local',severity:item.incident.severity});
  }catch(e){error=String(e.message).slice(0,400);}
  const finish=now;
  tx(db,()=>{
    const n=one(db,'SELECT lease_token FROM notifications WHERE id=?',item.id);if(n?.lease_token!==lease)return;
    if(!error){
      run(db,"UPDATE notifications SET state='DELIVERED',delivered_at=?,lease_token=NULL,lease_until=0,error=NULL WHERE id=?",finish,item.id);
      activity(db,'notification','Notification delivered: '+item.incident.rule_name,item.id,finish);
    }else{
      const dead=item.attempts>=maxAttempts;
      run(db,'UPDATE notifications SET state=?,next_attempt_at=?,lease_token=NULL,lease_until=0,error=? WHERE id=?',dead?'DEAD':'PENDING',finish+backoff(item.attempts),error,item.id);
      activity(db,'error','Notification '+(dead?'dead-lettered':'retry scheduled')+': '+error,item.id,finish);
      log('warn','notification_failed',{notificationId:item.id,attempt:item.attempts,dead,error});
    }
  });
  return true;
}
export function startWorker(db,cfg){
  let busy=false,stopped=false,lastOffline=0;
  // Separate notification loop keeps a slow webhook from stalling event processing.
  let notifying=false;
  async function notificationTick(){
    if(stopped||notifying)return;notifying=true;
    try{await deliverNotification(db,{webhook:cfg.webhook,maxAttempts:cfg.maxAttempts});}
    catch(e){log('error','notification_loop_failed',{error:e.message});}
    finally{notifying=false;}
  }
  function tick(){
    if(stopped||busy)return;busy=true;
    try{
      const now=Date.now();
      processBatch(db,{now,batch:cfg.batch,maxAttempts:cfg.maxAttempts});
      if(now-lastOffline>=1000){checkOffline(db,now);lastOffline=now;setMeta(db,'worker_heartbeat',now);}
    }catch(e){log('error','worker_tick_failed',{error:e.message});}
    finally{busy=false;}
  }
  const a=setInterval(tick,250),b=setInterval(notificationTick,500);tick();
  return async()=>{stopped=true;clearInterval(a);clearInterval(b);while(notifying)await new Promise(r=>setTimeout(r,50));};
}
