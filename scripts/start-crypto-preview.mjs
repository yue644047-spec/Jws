import { resolve } from 'node:path';
import { once } from 'node:events';
import { defaults } from '../hub/src/config.ts';
import { readModelApiConfig, readModelApiError } from '../hub/src/model-api.ts';
import { createHub } from '../hub/src/server.ts';
import { createDashboard } from '../hub/src/dashboard.ts';
const cfg={...defaults(),host:'127.0.0.1',port:7791,dashboardPort:7792,dataDir:resolve('artifacts/crypto-live'),demo:true,
  enableAi:false,desktopReminders:false,copyVerificationCodes:false,external:{...defaults().external,enabled:false},modelApi:readModelApiConfig(),modelApiError:readModelApiError()};
const hub=createHub(cfg,{startScheduler:false}),dashboard=createDashboard(cfg);
hub.server.listen(cfg.port,cfg.host);await once(hub.server,'listening');dashboard.listen(cfg.dashboardPort,'127.0.0.1');await once(dashboard,'listening');
console.log('Crypto preview: http://127.0.0.1:'+cfg.dashboardPort+'/#market');
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{hub.server.close();dashboard.close();hub.server.closeIdleConnections();dashboard.closeIdleConnections();});
