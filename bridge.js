/* manifest content script: world MAIN. Read-only page adapter, no engine access. */
(() => {
  'use strict';
  if (window.__chessHelper2Bridge) return;
  window.__chessHelper2Bridge = true;
  const prefixes = ['/analysis','/play/computer','/play/online','/game','/play/coach','/practice','/drills','/endgames','/lessons','/learn','/openings','/explorer','/games','/puzzles/learning','/puzzles/custom','/puzzles/problem','/daily-chess-puzzle'];
  const segment = (p, s) => p === s || p.startsWith(s + '/');
  function allowed() {
    try {
      const u = new URL(location.href), p = decodeURIComponent(u.pathname).replace(/\/+/g, '/');
      return u.protocol === 'https:' && !u.username && !u.password &&
        (u.hostname === 'chess.com' || u.hostname.endsWith('.chess.com')) &&
        !p.includes('\\') && !/(?:^|\/)\.\.?(?:\/|$)/.test(p) &&
        (p === '/play' || prefixes.some(s => segment(p, s)));
    } catch (_) { return false; }
  }
  function locateBoard() {
    let best = null, score = 0;
    for (const b of document.querySelectorAll('wc-chess-board, chess-board, .board')) {
      const r = b.getBoundingClientRect();
      if (r.width < 160 || r.height < 160 || Math.abs(r.width-r.height) > r.width*.15 ||
          getComputedStyle(b).visibility === 'hidden') continue;
      const n = b.querySelectorAll('.piece').length, s = n*100000+r.width*r.height;
      if (n >= 2 && s > score) { best = b; score = s; }
    }
    return best;
  }
  function signature(b) {
    if (!b) return '';
    return [...b.querySelectorAll('.piece')].map(el => {
      const c = [...el.classList];
      return [c.find(x => /^[wb][pnbrqk]$/.test(x)) || '?',
        c.find(x => /^square-[1-8][1-8]$/.test(x)) || '?'].join(':');
    }).sort().join('|');
  }
  function call(game, name) {
    try { return typeof game?.[name] === 'function' ? game[name]() : null; }
    catch (_) { return null; }
  }
  function validFen(fen) {
    if (typeof fen !== 'string' || fen.length > 150) return false;
    const f = fen.trim().split(/\s+/), rows = f[0].split('/');
    return f.length === 6 && rows.length === 8 &&
      rows.every(r => /^[prnbqkPRNBQK1-8]+$/.test(r) &&
        [...r].reduce((n,c) => n + (/[1-8]/.test(c) ? +c : 1), 0) === 8) &&
      /^[wb]$/.test(f[1]) && /^(?:-|K?Q?k?q?)$/.test(f[2]) && f[2] !== '' &&
      /^(?:-|[a-h][36])$/.test(f[3]) && /^\d+$/.test(f[4]) && /^[1-9]\d*$/.test(f[5]);
  }
  let sequence = 0;
  // Isolated-world history methods cannot observe page-world pushState calls.
  for (const name of ['pushState','replaceState']) {
    const original = history[name];
    history[name] = function (...args) {
      const before = location.href;
      const value = Reflect.apply(original, this, args);
      if (before !== location.href) window.dispatchEvent(new Event('chesshelper:navigation'));
      return value;
    };
  }
  window.addEventListener('chesshelper:read', () => {
    if (!allowed()) return;
    const board = locateBoard(), game = board?.game;
    // Sites may expose the same full FEN on either the game or board.
    // The isolated script checks that its placement matches the visible board.
    const candidates = [call(game, 'getFEN'), call(game, 'getFen'),
      call(board, 'getFEN'), call(board, 'getFen'),
      typeof game?.fen === 'string' ? game.fen : null,
      board?.getAttribute('data-fen'), board?.getAttribute('fen')];
    const raw = candidates.find(validFen);
    const fen = raw ? raw.trim().replace(/\s+/g, ' ') : null;
    const turn = call(game, 'getTurn'), playingAs = call(game, 'getPlayingAs');
    const history = call(game, 'getHistorySANs');
    window.postMessage({
      source: 'chesshelper-page', url: location.href, sequence: ++sequence,
      fen, turn: typeof turn === 'string' ? turn.slice(0, 16) : null,
      playingAs: typeof playingAs === 'string' ? playingAs.slice(0, 16) : null,
      historySANs: Array.isArray(history) ? history.filter(x => typeof x === 'string').slice(-512).map(x => x.slice(0, 32)) : [],
      signature: signature(board), exact: !!fen
    }, location.origin);
  });
})();
