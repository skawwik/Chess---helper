/* Shared URL gate. Load in each extension world that needs it. */
(() => {
  'use strict';
  const paths = Object.freeze([
    '/analysis', '/play/computer', '/play/online', '/game', '/play/coach',
    '/practice', '/drills', '/endgames', '/lessons', '/learn', '/openings',
    '/explorer', '/games', '/puzzles/learning', '/puzzles/custom',
    '/puzzles/problem', '/daily-chess-puzzle'
  ]);
  const segment = (path, prefix) => path === prefix || path.startsWith(prefix + '/');
  function allowed(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password ||
          !(url.hostname === 'chess.com' || url.hostname.endsWith('.chess.com'))) return false;
      // Decode before matching and reject unexpected separators.
      const path = decodeURIComponent(url.pathname).replace(/\/+/g, '/');
      if (path.includes('\\') || /(?:^|\/)\.\.?(?:\/|$)/.test(path)) return false;
      return path === '/play' || paths.some(prefix => segment(path, prefix));
    } catch (_) { return false; }
  }
  globalThis.ChessHelperPolicy = Object.freeze({ allowed });
})();
