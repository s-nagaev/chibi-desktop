/* ============================================================
   chibi desktop — theme loading (shared, all screens)
   Applies the persisted theme to <html data-theme="..."> before
   first paint to avoid a flash of the wrong palette.
   ============================================================ */
(function () {
  "use strict";

  var THEMES = ["claude", "light", "tokyo-night", "github-dark", "dracula", "monokai"];
  var KEY = "chibi-theme";
  var DEFAULT = "claude";

  function getTheme() {
    try {
      var t = localStorage.getItem(KEY);
      return THEMES.indexOf(t) !== -1 ? t : DEFAULT;
    } catch (e) {
      return DEFAULT;
    }
  }

  function applyTheme(t) {
    if (THEMES.indexOf(t) === -1) t = DEFAULT;
    document.documentElement.setAttribute("data-theme", t);
    try { localStorage.setItem(KEY, t); } catch (e) { /* private mode: theme just won't persist */ }
  }

  applyTheme(getTheme());

  /* Exposed for the pickers in index.html / settings.html */
  window.chibiTheme = { THEMES: THEMES, get: getTheme, apply: applyTheme };
})();
