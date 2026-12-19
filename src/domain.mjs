import {randomUUID} from 'node:crypto';
import {q,one,run,tx,activity,increment,revision,meta} from './db.mjs';
export class HttpError extends Error{constructor(status,message){super(message);this.status=status;}}
const fail=(m)=>{throw new HttpError(400,m);};
const obj=(v)=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const id=(v,k)=>{if(typeof v!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(v))fail(k+' must be 1–128 safe identifier characters');return v;};
const str=(v,k,max=120)=>{if(typeof v!=='string'||!v.trim()||v.length>max)fail(k+' must be a non-empty string of at most '+max+' characters');return v.trim();};
const numeric=(v,k,min,max)=>{if(typeof v!=='number'||!Number.isFinite(v)||v<min||v>max)fail(k+' must be a number between '+min+' and '+max);return v;};
export function validateEvent(e,now=Date.now()) {
  if(!obj(e))fail('Event must be an object');
  const eventId=id(e.id,'id'),deviceId=id(e.deviceId,'deviceId'),type=id(e.type,'type');
  if(typeof e.timestamp!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(e.timestamp))fail('timestamp must be ISO-8601 with timezone');
  const occurredAt=Date.parse(e.timestamp);
  if(!Number.isFinite(occurredAt)||occurredAt<0||occurredAt>now+300000)fail('Invalid or excessively future timestamp');
  if(!obj(e.payload))fail('payload must be an object');
  if(type==='temperature')numeric(e.payload.temperature,'payload.temperature',-273.15,2000);
  if(Buffer.byteLength(JSON.stringify(e.payload))>8192)fail('payload exceeds 8 KiB');
  // Canonical JSON for equality independent of key order.
  const stable=v=>Array.isArray(v)?v.map(stable):obj(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
  return {id:eventId,deviceId,type,occurredAt,payload:JSON.stringify(stable(e.payload))};
}
export function registerDevice(db,input,now=Date.now()) {
  if(!obj(input))fail('Device must be an object');
  const deviceId=id(input.id,'id'),name=str(input.name,'name'),location=str(input.location,'location');
  const offlineAfter=numeric(input.offlineAfter??30,'offlineAfter',5,86400);if(!Number.isInteger(offlineAfter))fail('offlineAfter must be an integer');
  return tx(db,()=>{
    if(one(db,'SELECT id FROM devices WHERE id=?',deviceId))throw new HttpError(409,'Device ID already exists');
    run(db,'INSERT INTO devices(id,name,location,registered_at,offline_after) VALUES(?,?,?,?,?)',deviceId,name,location,now,offlineAfter);
    activity(db,'device','Registered '+name,deviceId,now);
    return one(db,'SELECT * FROM devices WHERE id=?',deviceId);
  });
}
export function ingest(db,input,{now=Date.now(),maxBacklog=10000}={}) {
  const raw=Array.isArray(input)?input:[input];
  if(!raw.length||raw.length>250)fail('Submit 1–250 events per request');
  const events=raw.map(e=>validateEvent(e,now));
  return tx(db,()=>{
    const pending=one(db,"SELECT COUNT(*) AS n FROM events WHERE state='PENDING'").n;
    let accepted=0,duplicates=0;
    for(const e of events){
      const existing=one(db,'SELECT * FROM events WHERE id=?',e.id);
      if(existing) {
        if(existing.device_id!==e.deviceId||existing.type!==e.type||existing.occurred_at!==e.occurredAt||existing.payload!==e.payload)throw new HttpError(409,'Event ID reused with different content: '+e.id);
        duplicates++;increment(db,'duplicates');continue;
      }
      if(!one(db,'SELECT id FROM devices WHERE id=?',e.deviceId))throw new HttpError(404,'Unknown device: '+e.deviceId);
      if(pending+accepted>=maxBacklog)throw new HttpError(429,'Event queue full; retry with the same IDs');
      run(db,'INSERT INTO events(id,device_id,occurred_at,received_at,type,payload,next_attempt_at) VALUES(?,?,?,?,?,?,?)',e.id,e.deviceId,e.occurredAt,now,e.type,e.payload,now);
      // Receipt time measures connectivity; event time controls the newest reading.
      run(db,'UPDATE devices SET last_received_at=MAX(COALESCE(last_received_at,0),?) WHERE id=?',now,e.deviceId);
      run(db,'UPDATE devices SET latest_event_at=?,latest_type=?,latest_payload=? WHERE id=? AND (latest_event_at IS NULL OR latest_event_at<?)',e.occurredAt,e.type,e.payload,e.deviceId,e.occurredAt);
      accepted++;
    }
    activity(db,'ingestion',accepted+' accepted · '+duplicates+' duplicate'+(duplicates===1?'':'s'),null,now);
    return {accepted,duplicates};
  });
}
export function createRule(db,input,now=Date.now()) {
  if(!obj(input))fail('Rule must be an object');
  const name=str(input.name,'name'),kind=input.kind,severity=input.severity??'MEDIUM';
  if(!['THRESHOLD','OFFLINE','EVENT_TYPE'].includes(kind))fail('Unknown rule kind');
  if(!['LOW','MEDIUM','HIGH','CRITICAL'].includes(severity))fail('Invalid severity');
  const deviceId=input.deviceId?id(input.deviceId,'deviceId'):null;
  if(input.enabled!==undefined&&typeof input.enabled!=='boolean')fail('enabled must be boolean');
  const threshold=kind==='THRESHOLD'?numeric(input.threshold,'threshold',-273.15,2000):kind==='OFFLINE'?numeric(input.threshold,'threshold seconds',5,86400):null;
  const eventType=kind==='EVENT_TYPE'?id(input.eventType,'eventType'):null;
  return tx(db,()=>{
    if(deviceId&&!one(db,'SELECT id FROM devices WHERE id=?',deviceId))throw new HttpError(404,'Device not found');
    const ruleId=randomUUID();
    run(db,'INSERT INTO rules(id,name,kind,device_id,threshold,event_type,severity,enabled,created_at) VALUES(?,?,?,?,?,?,?,?,?)',ruleId,name,kind,deviceId,threshold,eventType,severity,input.enabled===false?0:1,now);
    activity(db,'rule','Created rule: '+name,ruleId,now);return one(db,'SELECT * FROM rules WHERE id=?',ruleId);
  });
}
export function toggleRule(db,ruleId,enabled,now=Date.now()) {
  if(typeof enabled!=='boolean')fail('enabled must be boolean');
  return tx(db,()=>{
    const r=one(db,'SELECT * FROM rules WHERE id=?',ruleId);if(!r)throw new HttpError(404,'Rule not found');
    run(db,'UPDATE rules SET enabled=? WHERE id=?',Number(enabled),ruleId);
    activity(db,'rule',(enabled?'Enabled ':'Disabled ')+r.name,ruleId,now);return one(db,'SELECT * FROM rules WHERE id=?',ruleId);
  });
}
export function transition(db,incidentId,status,note='',now=Date.now()) {
  if(!['ACKNOWLEDGED','RESOLVED'].includes(status))fail('Invalid target status');
  if(typeof note!=='string'||note.length>500)fail('Resolution note must be at most 500 characters');
  return tx(db,()=>{
    const i=one(db,'SELECT * FROM incidents WHERE id=?',incidentId);if(!i)throw new HttpError(404,'Incident not found');
    if(i.status===status)return i;
    if(i.status==='RESOLVED'||(status==='ACKNOWLEDGED'&&i.status!=='OPEN'))throw new HttpError(409,'Invalid incident transition');
    if(status==='ACKNOWLEDGED')run(db,"UPDATE incidents SET status=?,acknowledged_at=? WHERE id=?",status,now,incidentId);
    else run(db,"UPDATE incidents SET status=?,resolved_at=?,resolution=? WHERE id=?",status,now,note.trim(),incidentId);
    activity(db,'incident',i.rule_name+' → '+status.toLowerCase(),incidentId,now);return one(db,'SELECT * FROM incidents WHERE id=?',incidentId);
  });
}
export function retryFailed(db,kind,recordId,now=Date.now()) {
  const table=kind==='events'?'events':kind==='notifications'?'notifications':null;
  if(!table)fail('Unknown queue');
  return tx(db,()=>{
    const r=run(db,`UPDATE ${table} SET state='PENDING',attempts=0,next_attempt_at=?,error=NULL WHERE id=? AND state='DEAD'`,now,recordId);
    if(!r.changes)throw new HttpError(409,'Only dead-letter records can be retried');
    activity(db,'retry','Manually retried '+kind,recordId,now);return {retried:true};
  });
}
const unpack=e=>({...e,payload:JSON.parse(e.payload)});
export function snapshot(db,now=Date.now()) {
  const devices=q(db,'SELECT * FROM devices ORDER BY name').map(d=>({...d,status:d.last_received_at===null?(now-d.registered_at>=d.offline_after*1000?'OFFLINE':'WAITING'):now-d.last_received_at>=d.offline_after*1000?'OFFLINE':'ONLINE',latest_payload:d.latest_payload?JSON.parse(d.latest_payload):null}));
  const incidents=q(db,`SELECT i.*,d.name AS device_name FROM incidents i JOIN devices d ON d.id=i.device_id ORDER BY CASE i.status WHEN 'OPEN' THEN 0 WHEN 'ACKNOWLEDGED' THEN 1 ELSE 2 END,i.last_matched_at DESC LIMIT 250`);
  const stats=one(db,`SELECT COUNT(*) AS total,SUM(CASE WHEN state='PENDING' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN state='PROCESSED' THEN 1 ELSE 0 END) AS processed,SUM(CASE WHEN state='DEAD' THEN 1 ELSE 0 END) AS dead FROM events`);
  const notificationStats=one(db,"SELECT COUNT(*) AS total, SUM(state='PENDING') AS pending, SUM(state='DEAD') AS dead, SUM(state='DELIVERED') AS delivered FROM notifications");
  const active=one(db,"SELECT COUNT(*) AS n FROM incidents WHERE status!='RESOLVED'").n;
  const recentEvents=q(db,'SELECT * FROM events ORDER BY received_at DESC,rowid DESC LIMIT 100').map(unpack);
  const minute=Math.floor(now/60000)*60000;
  const chart=Array.from({length:12},(_,i)=>({at:minute-(11-i)*60000,count:0}));
  for(const b of q(db,'SELECT CAST(received_at/60000 AS INTEGER)*60000 AS bucket,COUNT(*) AS n FROM events WHERE received_at>=? GROUP BY bucket',chart[0].at)){
    const item=chart.find(c=>c.at===b.bucket);if(item)item.count=b.n;
  }
  return {now,revision:revision(db),devices,rules:q(db,'SELECT * FROM rules ORDER BY created_at,id'),incidents,events:recentEvents,
    notifications:q(db,'SELECT n.*,i.rule_name,i.device_id FROM notifications n JOIN incidents i ON n.incident_id=i.id ORDER BY n.created_at DESC LIMIT 100'),
    activity:q(db,'SELECT * FROM activity ORDER BY seq DESC LIMIT 50'),chart,
    stats:{...stats,active,online:devices.filter(d=>d.status==='ONLINE').length,offline:devices.filter(d=>d.status==='OFFLINE').length,duplicates:Number(meta(db,'duplicates')),rejected:Number(meta(db,'rejected')),notificationStats,workerHeartbeat:Number(meta(db,'worker_heartbeat'))}
  };
}
export function incidentDetails(db,incidentId){
  const incident=one(db,'SELECT * FROM incidents WHERE id=?',incidentId);if(!incident)throw new HttpError(404,'Incident not found');
  return {...incident,events:q(db,'SELECT e.* FROM matches m JOIN events e ON e.id=m.event_id WHERE m.incident_id=? ORDER BY m.matched_at DESC LIMIT 100',incidentId).map(unpack)};
}
