import {UciEngine, analyze} from './analysis.js';
let engine, worker, pending=null, busy=false, active=null;
function createEngine() {
  const multi=globalThis.crossOriginIsolated && typeof SharedArrayBuffer!=='undefined';
  worker = new Worker('vendor/stockfish-19-lite'+(multi?'':'-single')+'.js');
  let listener=()=>{};
  worker.onmessage=e=>{if(typeof e.data==='string')listener(e.data);};
  worker.onerror=e=>{ console.error('Stockfish',e.message); if(active)chrome.runtime.sendMessage({type:'ENGINE_UPDATE',tabId:active.tabId,requestId:active.requestId,result:{error:'Не удалось запустить Stockfish. Перезагрузите расширение.',done:true}}).catch(()=>{}); };
  engine=new UciEngine({threads:multi?Math.max(1,Math.min(2,navigator.hardwareConcurrency||2)):1,send:line=>worker.postMessage(line),onLine:fn=>{listener=fn;}});
  return engine;
}
async function drain() {
  if(busy)return;busy=true;
  try {
    while(pending) {
      const job=pending;pending=null;active={...job,cancelled:false};const token=active;
      try {
        await analyze(engine||createEngine(),job.fen,{sacrifices:job.sacrifices,alive:()=>!token.cancelled,emit:result=>{
          if(!token.cancelled)chrome.runtime.sendMessage({type:'ENGINE_UPDATE',tabId:job.tabId,requestId:job.requestId,result}).catch(()=>{});
        }});
      } catch(error) {
        if(!token.cancelled)chrome.runtime.sendMessage({type:'ENGINE_UPDATE',tabId:job.tabId,requestId:job.requestId,result:{error:error.message,done:true}}).catch(()=>{});
      }
      if(active===token)active=null;
    }
  } finally {busy=false;}
}
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  // Content scripts have sender.tab; only our service worker may address the engine.
  if(sender.id!==chrome.runtime.id||sender.tab||message?.target!=='offscreen')return;
  if(message.type==='ENGINE_CANCEL') {
    if(active&&(!message.tabId||active.tabId===message.tabId)){active.cancelled=true;engine?.stop();}
    if(pending&&(!message.tabId||pending.tabId===message.tabId))pending=null;
    respond({ok:true});return;
  }
  if(message.type==='ENGINE_ANALYZE') {
    if(!globalThis.ChessHelperPolicy.allowed(message.url)){respond({ok:false,error:'Выключено'});return;}
    if(active){active.cancelled=true;engine?.stop();}
    pending=message;respond({ok:true});void drain();
  }
});
