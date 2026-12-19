import {config,log} from './config.mjs';
import {openDb} from './db.mjs';
import {startWorker} from './processor.mjs';
const cfg=config(),db=openDb(cfg.dbPath);
const stop=startWorker(db,cfg);
log('info','worker_started',{database:cfg.dbPath});
let stopping=false;
async function shutdown(){if(stopping)return;stopping=true;await stop();db.close();process.exit(0);}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
