importScripts('policy.js');
const requests=new Map();let creating;
// Preserve the order of CANCEL and ANALYZE messages from each tab. Without
// this, an older cancellation can arrive after a new search has started.
const tabQueues=new Map();
function enqueue(tabId, action) {
  if (!tabId) return Promise.resolve().then(action);
  const previous=tabQueues.get(tabId)||Promise.resolve();
  const next=previous.catch(()=>{}).then(action);
  tabQueues.set(tabId,next);
  next.finally(()=>{if(tabQueues.get(tabId)===next)tabQueues.delete(tabId);}).catch(()=>{});
  return next;
}
async function offscreen() {
  if(await chrome.offscreen.hasDocument())return;
  if(!creating)creating=chrome.offscreen.createDocument({url:'offscreen.html',reasons:['WORKERS'],justification:'Локальный Stockfish WASM для анализа шахматных позиций'}).finally(()=>{creating=null;});
  await creating;
}
async function cancel(tabId) {
  requests.delete(tabId);
  if(await chrome.offscreen.hasDocument())await chrome.runtime.sendMessage({target:'offscreen',type:'ENGINE_CANCEL',tabId}).catch(()=>{});
}
async function allowedSender(sender) {
  if(!sender.tab?.id || sender.frameId!==0 || !ChessHelperPolicy.allowed(sender.url))return false;
  try {const tab=await chrome.tabs.get(sender.tab.id);return ChessHelperPolicy.allowed(tab.url);}catch{return false;}
}
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(message?.type==='ANALYZE'||message?.type==='CANCEL') {
    enqueue(sender.tab?.id,async()=>{
      const permitted=await allowedSender(sender);
      if(!permitted){if(sender.tab?.id)await cancel(sender.tab.id);return {ok:false,error:'Выключено: здесь подсказки запрещены.'};}
      if(message.type==='CANCEL'){await cancel(sender.tab.id);return {ok:true};}
      if(typeof message.fen!=='string'||message.fen.length>200||!/^\S+ [wb] [KQkq-]+ (?:[a-h][36]|-) \d+ \d+$/.test(message.fen)||typeof message.requestId!=='string'||message.requestId.length>160)return {ok:false,error:'Некорректная позиция'};
      const id=sender.tab.id;
      const request={requestId:message.requestId,url:sender.url};requests.set(id,request);
      await offscreen();
      // Re-check after asynchronous creation/navigation; a superseded request cannot start.
      const tab=await chrome.tabs.get(id);
      if(requests.get(id)!==request||!ChessHelperPolicy.allowed(tab.url))return {ok:false,error:'Позиция изменилась'};
      await chrome.runtime.sendMessage({target:'offscreen',type:'ENGINE_ANALYZE',tabId:id,requestId:message.requestId,url:tab.url,fen:message.fen,sacrifices:message.sacrifices!==false});
      return {ok:true};
    }).then(respond,error=>respond({ok:false,error:error.message}));return true;
  }
  if(message?.type==='ENGINE_UPDATE' && sender.id===chrome.runtime.id && !sender.tab && sender.url===chrome.runtime.getURL('offscreen.html')) {
    (async()=>{
      const request=requests.get(message.tabId);
      // A restarted worker may have no in-memory entry; content request IDs still reject stale updates.
      if(request&&request.requestId!==message.requestId)return;
      const tab=await chrome.tabs.get(message.tabId);
      if(!ChessHelperPolicy.allowed(tab.url)){await cancel(message.tabId);return;}
      await chrome.tabs.sendMessage(message.tabId,{type:'ANALYSIS',requestId:message.requestId,...message.result},{frameId:0});
    })().catch(()=>{});
  }
});
chrome.tabs.onUpdated.addListener((id,change)=>{if(change.url)void enqueue(id,()=>cancel(id)).catch(()=>{});});
chrome.tabs.onRemoved.addListener(id=>void enqueue(id,()=>cancel(id)).catch(()=>{}));
