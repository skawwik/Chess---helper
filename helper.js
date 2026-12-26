/* ISOLATED content script. Requires policy.js + helper.css; bridge.js runs in MAIN. */
(() => {
  'use strict';
  if (window.__chessHelper2Installed) return;
  window.__chessHelper2Installed = true;
  // Independent gate: a missing or loosened shared policy cannot enable other routes.
  const paths = ['/analysis','/play/computer','/play/online','/game','/play/coach','/practice','/drills','/endgames','/lessons','/learn','/openings','/explorer','/games','/puzzles/learning','/puzzles/custom','/puzzles/problem','/daily-chess-puzzle'];
  const segment = (p,s) => p === s || p.startsWith(s + '/');
  function allowed() {
    try {
      const u = new URL(location.href), p = decodeURIComponent(u.pathname).replace(/\/+/g,'/');
      return u.protocol === 'https:' && !u.username && !u.password &&
        (u.hostname === 'chess.com' || u.hostname.endsWith('.chess.com')) &&
        !p.includes('\\') && !/(?:^|\/)\.\.?(?:\/|$)/.test(p) &&
        (p === '/play' || paths.some(s => segment(p,s))) &&
        globalThis.ChessHelperPolicy?.allowed(location.href) === true;
    } catch (_) { return false; }
  }
  const panel = document.createElement('section');
  panel.id = 'ch2-panel'; panel.lang = 'ru'; panel.setAttribute('aria-label','ChessHelper 2.0.3');
  panel.innerHTML = `
    <div class="ch2-header"><div><div class="ch2-brand">ChessHelper 2.0.3</div><div class="ch2-engine">Stockfish 19 · подсказки</div></div><button id="ch2-toggle" type="button" aria-pressed="true">Выключить</button></div>
    <div class="ch2-controls">
      <label for="ch2-mode">Режим<select id="ch2-mode"><option value="creative">С жертвами</option><option value="best">Только лучший</option></select></label>
      <label for="ch2-side">Сейчас ходят<select id="ch2-side"><option value="auto">Определить</option><option value="w">Белые</option><option value="b">Чёрные</option></select></label>
    </div>
    <div id="ch2-result" role="status" aria-live="polite" aria-atomic="true">Ищу доску…</div>
    <div id="ch2-detail"></div><div id="ch2-pv" aria-label="Вариант анализа"></div>
    <button id="ch2-refresh" type="button">Обновить подсказку</button>
    <div class="ch2-footer">Используйте только с разрешения площадки. Линия — вариант, не прогноз.</div>`;
  document.documentElement.appendChild(panel);
  const $ = id => panel.querySelector('#' + id);
  const result = $('ch2-result'), detail = $('ch2-detail'), pv = $('ch2-pv');
  const side = $('ch2-side'), mode = $('ch2-mode'), toggle = $('ch2-toggle');
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns,'svg');
  svg.id='ch2-overlay'; svg.setAttribute('aria-hidden','true');
  svg.innerHTML = '<defs><marker id="ch2-arrowhead" markerWidth="4" markerHeight="4" refX="3" refY="2" orient="auto"><path d="M0,0 L4,2 L0,4 Z" fill="#f4bf67"/></marker></defs><line id="ch2-arrow" marker-end="url(#ch2-arrowhead)" style="display:none"/>';
  document.documentElement.appendChild(svg);
  const arrow = svg.querySelector('#ch2-arrow');
  let enabled=true, href=location.href, activeId='', sequence=0, lastKey='';
  let board=null, boardForHistory=null, move='', acceptedPlacement='', acceptedFen='', limitation='';
  let previous=null, inferredTurn=null, explicitPlacement='', candidate='', candidateAt=0;
  let lastExactAt=0, lastBridgeSequence=0, navigationPending=false;
  const session = globalThis.crypto?.randomUUID?.() || String(Date.now()) + Math.random().toString(36).slice(2);
  function send(message, callback) {
    try {
      chrome.runtime.sendMessage(message, response => {
        const error = chrome.runtime.lastError;
        if (callback) callback(error, response);
      });
    } catch (_) { if (callback) callback(new Error('runtime unavailable')); }
  }
  function clear(text) {
    activeId=''; lastKey=''; move=''; acceptedPlacement=''; acceptedFen='';
    arrow.style.display='none'; arrow.removeAttribute('data-from'); arrow.removeAttribute('data-to');
    pv.textContent=''; detail.textContent='';
    if (text) result.textContent=text;
    send({type:'CANCEL'});
  }
  function resetHistory() {
    previous=null; inferredTurn=null; explicitPlacement=''; candidate=''; candidateAt=0;
    side.value='auto'; lastExactAt=0; lastBridgeSequence=0;
  }
  function guard() {
    if (!globalThis.location || !globalThis.document?.documentElement) return false;
    if (href !== location.href) {
      href=location.href; clear('Позиция меняется…'); resetHistory(); boardForHistory=null;
      navigationPending=false;
    }
    const ok=allowed();
    panel.classList.toggle('ch2-blocked',!ok);
    if (!ok || !enabled || navigationPending) {
      if (activeId || move || lastKey) clear('Выключено');
      result.textContent=!ok?'Выключено · здесь нет подсказок':!enabled?'Выключено':'Переход…';
      detail.textContent=''; pv.textContent=''; arrow.style.display='none';
      return false;
    }
    return true;
  }
  function locateBoard() {
    let best=null, score=0;
    for (const b of document.querySelectorAll('wc-chess-board, chess-board, .board')) {
      const r=b.getBoundingClientRect();
      if (r.width<160 || r.height<160 || Math.abs(r.width-r.height)>r.width*.15 ||
          getComputedStyle(b).visibility==='hidden') continue;
      const n=b.querySelectorAll('.piece').length, s=n*100000+r.width*r.height;
      if(n>=2 && s>score){best=b;score=s;}
    }
    return best;
  }
  function isFlipped(b) {
    return b.classList.contains('flipped') || b.getAttribute('flipped')==='true' ||
      !!b.querySelector('.coordinates.flipped') || !!b.closest('.board.flipped');
  }
  function readBoard(b) {
    if(!b)return null;
    const a=Array(64).fill(null), signature=[];
    for(const el of b.querySelectorAll('.piece')){
      const c=[...el.classList], p=c.find(x=>/^[wb][pnbrqk]$/.test(x));
      const sq=c.find(x=>/^square-[1-8][1-8]$/.test(x));
      signature.push((p||'?')+':'+(sq||'?'));
      if(!p||!sq)return null;
      const i=Number(sq[7])-1+8*(Number(sq[8])-1);
      if(a[i])return null; // Also reject identical duplicates during piece animations.
      a[i]=p;
    }
    if(a.filter(p=>p==='wk').length!==1 || a.filter(p=>p==='bk').length!==1)return null;
    return {a, placement:placement(a), signature:signature.sort().join('|')};
  }
  function placement(a) {
    const ranks=[];
    for(let y=7;y>=0;y--){
      let rank='', empty=0;
      for(let x=0;x<8;x++){
        const p=a[x+8*y];
        if(!p){empty++;continue;}
        if(empty){rank+=empty;empty=0;}
        rank+=p[0]==='w'?p[1].toUpperCase():p[1];
      }
      if(empty)rank+=empty;
      ranks.push(rank);
    }
    return ranks.join('/');
  }
  function normalizedTurn(value) {
    return value==='w'||value==='white'?'w':value==='b'||value==='black'?'b':null;
  }
  function changedTurn(before, after) {
    if(!before)return null;
    const changed=before.map((p,i)=>p!==after[i]?i:-1).filter(i=>i>=0);
    if(changed.length<2 || changed.length>4)return null;
    const sources=changed.filter(i=>before[i]&&!after[i]);
    const destinations=changed.filter(i=>after[i]);
    const colors=new Set();
    for(const from of sources)for(const to of destinations){
      const p=before[from], q=after[to];
      if(p[0]!==q[0])continue;
      const promotion=p[1]==='p' && /[qrbn]/.test(q[1]) && (to<8 || to>=56);
      if(p===q || promotion)colors.add(p[0]);
    }
    return colors.size===1?([...colors][0]==='w'?'b':'w'):null;
  }
  function highlightTurn(b,a) {
    const squares=new Set();
    for(const el of b.querySelectorAll('.highlight')){
      const sq=[...el.classList].find(c=>/^square-[1-8][1-8]$/.test(c));
      if(sq)squares.add(Number(sq[7])-1+8*(Number(sq[8])-1));
    }
    // Exactly one emptied origin and one occupied destination; selection alone is ambiguous.
    if(squares.size!==2)return null;
    const occupied=[...squares].filter(i=>a[i]), empty=[...squares].filter(i=>!a[i]);
    if(occupied.length!==1 || empty.length!==1)return null;
    const p=a[occupied[0]], from=empty[0], to=occupied[0];
    const dx=Math.abs(from%8-to%8), dy=Math.abs((from/8|0)-(to/8|0));
    const plausible=p[1]==='n'?dx*dy===2:p[1]==='k'?Math.max(dx,dy)===1:
      p[1]==='b'?dx===dy:p[1]==='r'?dx===0||dy===0:p[1]==='q'?dx===dy||dx===0||dy===0:
      dx<=1&&dy>=1&&dy<=2&&((p[0]==='w'&&to>from)||(p[0]==='b'&&to<from));
    return plausible?(p[0]==='w'?'b':'w'):null;
  }
  function validFen(raw) {
    if(typeof raw!=='string'||raw.length>150)return null;
    const f=raw.trim().split(/\s+/), rows=f[0].split('/');
    if(f.length!==6 || rows.length!==8 || !rows.every(r=>/^[prnbqkPRNBQK1-8]+$/.test(r)&&[...r].reduce((n,c)=>n+(/[1-8]/.test(c)?+c:1),0)===8) ||
      !/^[wb]$/.test(f[1]) || !/^(?:-|K?Q?k?q?)$/.test(f[2]) || !f[2] ||
      !/^(?:-|[a-h][36])$/.test(f[3]) || !/^\d+$/.test(f[4]) || !/^[1-9]\d*$/.test(f[5]))return null;
    return f.join(' ');
  }
  function synchronizeBoard() {
    const found=locateBoard();
    if(found!==boardForHistory){
      if(boardForHistory || activeId)clear('Ищу позицию…');
      resetHistory(); boardForHistory=found;
    }
    board=found;
    const data=readBoard(board);
    if(!data){
      if(activeId||move)clear('Позиция меняется…');
      result.textContent=board?'Ожидаю позицию…':'Откройте шахматную доску';
      return null;
    }
    if(acceptedPlacement && data.placement!==acceptedPlacement)clear('Позиция меняется…');
    if(explicitPlacement && data.placement!==explicitPlacement){side.value='auto';explicitPlacement='';}
    return data;
  }
  function analyze(fen,data,note) {
    if(!guard())return;
    const key=fen+'|'+mode.value;
    limitation=note;
    if(key===lastKey){draw();return;}
    clear('Ищу ход…');
    lastKey=key; acceptedFen=fen; acceptedPlacement=data.placement;
    activeId=session+':'+(++sequence);
    const id=activeId;
    detail.textContent=note || 'Точная позиция · анализ начинается';
    // sendMessage's response is acknowledgement only; hints arrive exclusively as ANALYSIS.
    send({type:'ANALYZE',requestId:id,fen,sacrifices:mode.value==='creative'}, (error,ack)=>{
      if(id!==activeId || !guard())return;
      if(error || ack?.ok===false){
        clear('Анализ недоступен');
        detail.textContent=error?'Обновите страницу после обновления расширения.':String(ack.error||'Запрос отклонён.').slice(0,180);
      }
    });
  }
  function fallback(data,turnFromPage) {
    const key=data.placement;
    if(candidate!==key){candidate=key;candidateAt=performance.now();return;}
    if(performance.now()-candidateAt<70)return;
    if(!previous || previous.placement!==key){
      inferredTurn=changedTurn(previous?.a,data.a) || highlightTurn(board,data.a);
      previous={placement:key,a:data.a.slice()};
    }
    const turn=turnFromPage || inferredTurn || (explicitPlacement===key?normalizedTurn(side.value):null);
    if(!turn){
      if(activeId||move)clear('Кто сейчас ходит?');
      result.textContent='Кто сейчас ходит?';
      detail.textContent='Выберите «Белые» или «Чёрные». Поворот доски не определяет ход.';
      return;
    }
    analyze(key+' '+turn+' - - 0 1',data,'Режим DOM: рокировка и взятие на проходе неизвестны и отключены; счётчики ходов условные.');
  }
  function requestRead() {
    if(!guard())return;
    const data=synchronizeBoard();
    if(!data)return;
    window.dispatchEvent(new Event('chesshelper:read'));
    // If MAIN injection is absent, retain a functional, explicitly limited DOM adapter.
    if(performance.now()-lastExactAt>600)fallback(data,null);
  }
  window.addEventListener('message',event=>{
    const message=event.data;
    if(event.source!==window || event.origin!==location.origin || !message ||
      message.source!=='chesshelper-page' || message.url!==location.href || !guard())return;
    if(!Number.isSafeInteger(message.sequence)||message.sequence<=lastBridgeSequence)return;
    lastBridgeSequence=message.sequence;
    const data=synchronizeBoard();
    if(!data || message.signature!==data.signature)return;
    const fen=validFen(message.fen);
    if(fen){
      if(fen.split(' ')[0]!==data.placement){if(activeId||move)clear('Позиция меняется…');return;}
      lastExactAt=performance.now(); previous={placement:data.placement,a:data.a.slice()};
      inferredTurn=null;
      analyze(fen,data,'');
    }else if(performance.now()-lastExactAt>600){
      fallback(data,normalizedTurn(message.turn));
    }
  });
  function draw() {
    if(!guard()||!move||!board?.isConnected||!acceptedPlacement){arrow.style.display='none';return;}
    const data=readBoard(board);
    if(!data || data.placement!==acceptedPlacement){clear('Позиция меняется…');return;}
    const r=board.getBoundingClientRect(), flipped=isFlipped(board);
    if(r.width<=0 || r.height<=0){arrow.style.display='none';return;}
    const point=s=>{
      let x=s.charCodeAt(0)-97,y=Number(s[1])-1;
      if(flipped)x=7-x;else y=7-y;
      return [r.left+(x+.5)*r.width/8,r.top+(y+.5)*r.height/8];
    };
    const from=move.slice(0,2),to=move.slice(2,4),[x1,y1]=point(from),[x2,y2]=point(to);
    for(const [k,v] of Object.entries({x1,y1,x2,y2}))arrow.setAttribute(k,String(v));
    arrow.setAttribute('stroke-width',String(Math.max(4,r.width/65)));
    arrow.setAttribute('data-from',from);arrow.setAttribute('data-to',to);arrow.style.display='';
  }
  chrome.runtime.onMessage.addListener(message=>{
    if(message?.type!=='ANALYSIS'||!guard()||!activeId||message.requestId!==activeId)return;
    const data=synchronizeBoard();
    if(!data || data.placement!==acceptedPlacement || !acceptedFen)return;
    if(message.error){
      clear('Анализ недоступен'); detail.textContent=String(message.error).slice(0,180); return;
    }
    if(typeof message.move!=='string'||! /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(message.move)){
      if(message.done){clear('Нет допустимых ходов');detail.textContent=limitation;}
      return;
    }
    move=message.move;
    const san=typeof message.san==='string'?message.san.slice(0,32):move;
    result.textContent=san+(message.sacrifice?' · жертва':'')+(message.done?'':' · уточняю');
    const depth=Number.isInteger(message.depth)&&message.depth>=0?'Глубина '+message.depth:'';
    let score='';
    if(Number.isFinite(message.score?.value)){
      if(message.score.type==='mate')score='Мат: '+message.score.value;
      if(message.score.type==='cp')score='Оценка: '+(message.score.value>0?'+':'')+(message.score.value/100).toFixed(2);
    }
    detail.textContent=[depth,score,limitation].filter(Boolean).join(' · ');
    pv.textContent=Array.isArray(message.pv)?'Линия: '+message.pv.filter(x=>typeof x==='string').slice(0,12).map(x=>x.slice(0,24)).join(' '):'';
    draw();
  });
  $('ch2-refresh').addEventListener('click',()=>{clear('Обновляю подсказку…');requestRead();});
  mode.addEventListener('change',()=>{clear('Ищу ход…');requestRead();});
  side.addEventListener('change',()=>{
    const data=readBoard(board); explicitPlacement=data?.placement||'';
    inferredTurn=null;clear('Уточняю сторону…');requestRead();
  });
  toggle.addEventListener('click',()=>{
    enabled=!enabled;clear(enabled?'Ищу доску…':'Выключено');
    toggle.textContent=enabled?'Выключить':'Включить';
    toggle.setAttribute('aria-pressed',String(enabled));
    if(enabled)requestRead();
  });
  function navigation() {
    clear('Переход…');resetHistory();navigationPending=false;
    requestRead();
  }
  window.addEventListener('chesshelper:navigation',navigation);
  window.addEventListener('popstate',navigation);
  window.addEventListener('hashchange',navigation);
  if(window.navigation){
    window.navigation.addEventListener('navigate',event=>{
      navigationPending=true;clear('Переход…');resetHistory();
      // Failed/intercepted navigation must not leave the helper stuck.
      event.signal?.addEventListener('abort',()=>{navigationPending=false;requestRead();},{once:true});
    });
    window.navigation.addEventListener('currententrychange',()=>{navigationPending=false;navigation();});
    window.navigation.addEventListener('navigateerror',()=>{navigationPending=false;requestRead();});
  }
  let queued=false;
  function scheduleRead() {
    if(queued)return;queued=true;
    queueMicrotask(()=>{queued=false;requestRead();});
  }
  new MutationObserver(records=>{
    const relevant=records.some(r=>{
      const target=r.target.nodeType===1?r.target:r.target.parentElement;
      if(target?.closest('#ch2-panel, #ch2-overlay'))return false;
      if(board && (target===board||board.contains(target)))return true;
      return [...r.addedNodes,...r.removedNodes].some(n=>n.nodeType===1&&
        (n.matches('wc-chess-board, chess-board, .board, .piece')||n.querySelector('wc-chess-board, chess-board, .board, .piece')));
    });
    if(relevant){if(guard())synchronizeBoard();scheduleRead();}
  }).observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:['class','flipped']});
  const resizeObserver=new ResizeObserver(()=>draw());
  // Board can be replaced by an SPA. Poll attaches the observer to the current board.
  let resizedBoard=null;
  setInterval(()=>{
    requestRead();
    if(board!==resizedBoard){resizeObserver.disconnect();if(board)resizeObserver.observe(board);resizedBoard=board;}
  },200);
  window.addEventListener('resize',draw,{passive:true});
  window.addEventListener('scroll',draw,{passive:true,capture:true});
  clear('Ищу доску…');requestRead();
})();
