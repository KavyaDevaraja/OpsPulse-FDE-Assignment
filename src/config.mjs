import path from 'node:path';
export function config(env=process.env) {
  const integer=(key,def,min,max)=> {
    const value=env[key]===undefined?def:Number(env[key]);
    if(!Number.isInteger(value)||value<min||value>max) throw Error('Invalid '+key);
    return value;
  };
  const boolean=(k,d)=>env[k]===undefined?d:env[k]==='true';
  return {
    host:env.HOST||'127.0.0.1',port:integer('PORT',8080,1,65535),
    dbPath:path.resolve(env.DB_PATH||'./data/opspulse.db'),embedded:boolean('EMBED_WORKER',true),
    demo:boolean('DEMO_MODE',true),operatorToken:env.OPERATOR_TOKEN||'',deviceToken:env.DEVICE_TOKEN||'',
    webhook:env.NOTIFICATION_WEBHOOK||'',batch:integer('WORKER_BATCH_SIZE',50,1,500),
    maxBacklog:integer('MAX_BACKLOG',10000,1,1000000),maxAttempts:integer('MAX_ATTEMPTS',5,1,20)
  };
}
export function log(level,message,details={}) {
  console.log(JSON.stringify({time:new Date().toISOString(),level,message,...details}));
}
