import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
export function openDb(filename) {
  if(filename!==':memory:') mkdirSync(path.dirname(filename),{recursive:true});
  const db=new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS devices(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, location TEXT NOT NULL,
    registered_at INTEGER NOT NULL, last_received_at INTEGER, latest_event_at INTEGER,
    latest_type TEXT, latest_payload TEXT, offline_after INTEGER NOT NULL DEFAULT 30
  );
  CREATE TABLE IF NOT EXISTS events(
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id),
    occurred_at INTEGER NOT NULL, received_at INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'PENDING', attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0, processed_at INTEGER, error TEXT
  );
  CREATE INDEX IF NOT EXISTS event_queue ON events(state,next_attempt_at,received_at);
  CREATE INDEX IF NOT EXISTS event_device ON events(device_id,occurred_at);
  CREATE TABLE IF NOT EXISTS rules(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, device_id TEXT REFERENCES devices(id),
    threshold REAL, event_type TEXT, severity TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS incidents(
    id TEXT PRIMARY KEY, rule_id TEXT NOT NULL REFERENCES rules(id), device_id TEXT NOT NULL REFERENCES devices(id),
    rule_name TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL,
    opened_at INTEGER NOT NULL, last_matched_at INTEGER NOT NULL, acknowledged_at INTEGER, resolved_at INTEGER,
    event_id TEXT REFERENCES events(id), latest_event_id TEXT REFERENCES events(id), match_count INTEGER NOT NULL DEFAULT 1,
    summary TEXT NOT NULL, resolution TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS active_incident ON incidents(rule_id,device_id) WHERE status IN ('OPEN','ACKNOWLEDGED');
  CREATE TABLE IF NOT EXISTS matches(
    incident_id TEXT NOT NULL REFERENCES incidents(id), event_id TEXT NOT NULL REFERENCES events(id),
    matched_at INTEGER NOT NULL, PRIMARY KEY(incident_id,event_id)
  );
  CREATE TABLE IF NOT EXISTS notifications(
    id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id), state TEXT NOT NULL DEFAULT 'PENDING',
    attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER NOT NULL DEFAULT 0, lease_token TEXT, created_at INTEGER NOT NULL, delivered_at INTEGER, error TEXT
  );
  CREATE INDEX IF NOT EXISTS notifications_queue ON notifications(state,next_attempt_at,lease_until);
  CREATE TABLE IF NOT EXISTS activity(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, ref TEXT
  );
  CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
  INSERT OR IGNORE INTO meta VALUES('worker_heartbeat','0');
  INSERT OR IGNORE INTO meta VALUES('duplicates','0');
  INSERT OR IGNORE INTO meta VALUES('rejected','0');
  `);
  return db;
}
export function tx(db,fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result=fn(); db.exec('COMMIT'); return result; }
  catch(err) { db.exec('ROLLBACK'); throw err; }
}
export const q=(db,sql,...params)=>db.prepare(sql).all(...params);
export const one=(db,sql,...params)=>db.prepare(sql).get(...params);
export const run=(db,sql,...params)=>db.prepare(sql).run(...params);
export const activity=(db,kind,message,ref=null,at=Date.now())=>run(db,'INSERT INTO activity(at,kind,message,ref) VALUES(?,?,?,?)',at,kind,message,ref);
export const setMeta=(db,k,v)=>run(db,'INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',k,String(v));
export const meta=(db,k)=>one(db,'SELECT value FROM meta WHERE key=?',k)?.value;
export const increment=(db,k)=>run(db,'UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key=?',k);
export function revision(db){return one(db,'SELECT COALESCE(MAX(seq),0) AS rev FROM activity').rev;}
export function seed(db,now=Date.now()) {
  tx(db,()=>{
    if(meta(db,'seeded')) return;
    for(const [id,name,location] of [
      ['sensor-01','Thermal sensor A1','Bengaluru · Plant A'],['sensor-02','Thermal sensor B2','Mysuru · Plant B'],
      ['sensor-03','Pump controller C3','Chennai · Plant C'],['sensor-04','Environmental sensor D4','Bengaluru · Plant A']
    ]) run(db,'INSERT OR IGNORE INTO devices(id,name,location,registered_at) VALUES(?,?,?,?)',id,name,location,now);
    for(const r of [
      ['rule-temperature','High temperature','THRESHOLD',null,75,null,'HIGH'],
      ['rule-offline','Device not reporting','OFFLINE',null,30,null,'MEDIUM'],
      ['rule-fault','Equipment fault','EVENT_TYPE',null,null,'fault','CRITICAL']
    ]) run(db,'INSERT OR IGNORE INTO rules(id,name,kind,device_id,threshold,event_type,severity,created_at) VALUES(?,?,?,?,?,?,?,?)',...r,now);
    setMeta(db,'seeded','1');
    activity(db,'system','Fleet and default monitoring rules initialized',null,now);
  });
}
