import {Chess} from './vendor/chess.js';
const values = {p:1,n:3.2,b:3.3,r:5,q:9,k:0};
export const uci = move => move.from + move.to + (move.promotion || '');
export function mateInOne(fen) {
  const board = new Chess(fen);
  for (const move of board.moves({verbose:true})) {
    board.move(move); const mate = board.isCheckmate(); board.undo();
    if (mate) return {move:uci(move),san:move.san,pv:[move.san],score:{type:'mate',value:1},depth:1,sacrifice:false,done:true,reason:'mate-in-one'};
  }
  return null;
}
function material(board, color) {
  return board.board().flat().reduce((n,p)=>n+(p ? values[p.type]*(p.color===color?1:-1):0),0);
}
// Legal static exchange on the offered piece's square, including optional refusal.
// This is a candidate detector, never a replacement for Stockfish verification.
export function sacrificeCost(fen, move) {
  const board = new Chess(fen), color = board.turn(), before = material(board,color);
  try { board.move({from:move.slice(0,2),to:move.slice(2,4),promotion:move[4]}); } catch { return 0; }
  const target = move.slice(2,4);
  function exchange(depth) {
    let score=material(board,color);
    if (!depth) return score;
    const minimizing=board.turn()!==color;
    for (const m of board.moves({verbose:true}).filter(m=>m.to===target && m.captured)) {
      board.move(m); const next=exchange(depth-1); board.undo();
      score = minimizing ? Math.min(score,next) : Math.max(score,next);
    }
    return score;
  }
  return Math.max(0, before-exchange(8));
}
export function winProbability(score) {
  if (score.type==='mate') return score.value>0 ? 1 : 0;
  return 1/(1+Math.exp(-score.value/185));
}
export function suitableSacrifice(best, candidate) {
  return best.score.type==='cp' && candidate.score.type==='cp' && candidate.score.value>=0 &&
    winProbability(best.score)-winProbability(candidate.score)<=0.02000001;
}
function parseInfo(line) {
  if (!line.startsWith('info ')) return null;
  const depth = line.match(/\bdepth (\d+)/), score=line.match(/\bscore (cp|mate) (-?\d+)/), pv=line.match(/\bpv (.+)$/);
  if (!depth || !score || !pv) return null;
  return {depth:+depth[1],score:{type:score[1],value:+score[2]},pv:pv[1].trim().split(/\s+/),multipv:+(line.match(/\bmultipv (\d+)/)?.[1]||1),bound:/\b(?:lowerbound|upperbound)\b/.test(line)};
}
export class UciEngine {
  constructor(transport) {
    this.transport=transport; this.listeners=new Set(); this.current=null;
    transport.onLine(line=>{ for(const listener of [...this.listeners]) listener(String(line)); });
    this.ready=this.initialize();
  }
  send(command) { this.transport.send(command); }
  waitFor(test, timeout=20000) {
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.listeners.delete(listener);reject(new Error('Stockfish не ответил'));},timeout);
      const listener=line=>{if(test(line)){clearTimeout(timer);this.listeners.delete(listener);resolve(line);}};
      this.listeners.add(listener);
    });
  }
  async initialize() {
    let wait=this.waitFor(l=>l==='uciok'); this.send('uci'); await wait;
    this.send('setoption name Hash value 32');
    this.send('setoption name Threads value '+(this.transport.threads||1));
    this.send('setoption name UCI_LimitStrength value false');
    wait=this.waitFor(l=>l==='readyok'); this.send('isready'); await wait;
  }
  stop() { if(this.current)this.send('stop'); }
  async search(fen,{movetime=5000,multiPV=4,searchmoves=null,onInfo=()=>{}}={}) {
    await this.ready;
    if (this.current) { this.stop(); await this.current; }
    const lines = new Map(), exactByMove=new Map(), latestByMove=new Map(); let latest=null;
    let resolveDone;
    const done=new Promise(resolve=>{resolveDone=resolve;});
    this.current=done;
    const listener=line=>{
      const info=parseInfo(line);
      if(info){
        // A stopped aspiration search may end with a bound: never erase its last exact PV.
        latestByMove.set(info.pv[0],info);
        if(!info.bound){lines.set(info.multipv,info);exactByMove.set(info.pv[0],info);}
        latest=info; onInfo(info,[...lines.values()]);
      } else if(line.startsWith('bestmove ')) {
        this.listeners.delete(listener); clearTimeout(timer);
        const bestmove=line.split(/\s+/)[1];
        resolveDone({move:bestmove,lines:[...lines.values()],bestExact:exactByMove.get(bestmove),bestLatest:latestByMove.get(bestmove),latest});
      }
    };
    this.listeners.add(listener);
    const timer=setTimeout(()=>{this.stop();setTimeout(()=>{if(this.listeners.delete(listener))resolveDone({move:null,lines:[...lines.values()],error:'Время ожидания Stockfish истекло'});},1500);},movetime+8000);
    this.send('setoption name MultiPV value '+multiPV);
    this.send('position fen '+fen);
    this.send('go movetime '+movetime+(searchmoves?' searchmoves '+searchmoves.join(' '):''));
    const result=await done; if(this.current===done)this.current=null; return result;
  }
}
function ranking(a,b) {
  const score = x=>x.score.type==='mate' ? (x.score.value>0 ? 100000-x.score.value : -100000-x.score.value) : x.score.value;
  return score(b)-score(a);
}
export function describe(fen, info, extra={}) {
  const board=new Chess(fen), pv=[];
  for(const move of info.pv||[]) {
    try { pv.push(board.move({from:move.slice(0,2),to:move.slice(2,4),promotion:move[4]}).san); } catch { break; }
    if(pv.length>=10)break;
  }
  return {move:info.pv?.[0]||info.move,san:pv[0],pv,score:info.score,depth:info.depth,sacrifice:false,done:false,...extra};
}
export async function analyze(engine,fen,{sacrifices=true,movetime=6000,confirmationTime=2200,alive=()=>true,emit=()=>{}}={}) {
  const board=new Chess(fen);
  if (board.isGameOver()) {
    const result={move:null,done:true,error:board.isCheckmate()?'Мат. Ходов нет.':board.isStalemate()?'Пат. Ходов нет.':'Позиция завершена: ничья.'};emit(result);return result;
  }
  const instant=mateInOne(fen);
  if(instant){if(alive())emit(instant);return instant;}
  let last=null,stopForMate=false;
  const search=await engine.search(fen,{movetime,multiPV:sacrifices?4:3,onInfo:(info,all)=>{
    if(!alive()){engine.stop();return;}
    if(info.bound)return;
    const valid=all.filter(x=>!x.bound&&x.depth>=Math.max(1,info.depth-1)).sort(ranking);
    const best=valid[0];if(!best)return;
    // Never replace a proved positive mate with a centipawn guess from an incomplete PV pass.
    if(last?.score?.type==='mate'&&last.score.value>0&&best.score.type!=='mate')return;
    last=describe(fen,best);emit(last);
    if(best.score.type==='mate'&&best.score.value===1&&!stopForMate){stopForMate=true;engine.stop();}
  }});
  if(!alive())return null;
  if(search.error)throw new Error(search.error);
  const available=search.lines.filter(x=>!x.bound);
  if(search.bestExact&&!available.includes(search.bestExact))available.push(search.bestExact);
  available.sort(ranking);
  let best=available[0];
  // bestmove is authoritative except when another PV proves a strictly shorter mate.
  const authoritative=search.bestExact||available.find(x=>x.pv[0]===search.move);
  if(authoritative && !(best?.score.type==='mate'&&best.score.value>0&&(authoritative.score.type!=='mate'||best.score.value<authoritative.score.value)))best=authoritative;
  if(!authoritative&&search.bestLatest){const result=describe(fen,search.bestLatest,{done:true,scoreBound:true});emit(result);return result;}
  if(!best){if(last){last={...last,done:true};emit(last);return last;}throw new Error('Stockfish не нашёл ход');}
  let chosen=best,sacrifice=false,offered=sacrificeCost(fen,best.pv[0])>=0.8;
  // No sacrifice can outrank a known forced mate. Verify sound offers by a second root-limited search.
  if(sacrifices && best.score.type==='cp') {
    const candidates=available.filter(x=>x.depth>=best.depth-1&&suitableSacrifice(best,x)&&sacrificeCost(fen,x.pv[0])>=0.8);
    candidates.sort((a,b)=>sacrificeCost(fen,b.pv[0])-sacrificeCost(fen,a.pv[0])||ranking(a,b));
    const candidate=candidates[0];
    if(candidate && alive()) {
      const confirmation=await engine.search(fen,{movetime:confirmationTime,multiPV:1,searchmoves:[candidate.pv[0]],onInfo:()=>{if(!alive())engine.stop();}});
      if(!alive())return null;
      const verified=confirmation.lines.find(x=>!x.bound&&x.pv[0]===candidate.pv[0]);
      if(verified && (verified.score.type==='mate'?verified.score.value>0:suitableSacrifice(best,verified))) {chosen=verified;sacrifice=true;}
    }
  }
  // Best-only still identifies a genuine offer, but never chooses an alternative for style.
  const result=describe(fen,chosen,{done:true,sacrifice,offered:chosen===best&&offered});
  if(alive())emit(result);return result;
}
