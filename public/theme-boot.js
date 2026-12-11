(function () {
  try {
    var theme = localStorage.getItem('mynotepad.theme');
    var dark =
      theme === 'dark' ||
      (theme !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    var root = document.documentElement;
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    var style = localStorage.getItem('mynotepad.uiStyle');
    root.setAttribute('data-style', style === 'classic' ? 'classic' : 'modern');
    var align = localStorage.getItem('mynotepad.tabAlign');
    if (align === 'left' || align === 'center' || align === 'right') {
      root.setAttribute('data-tab-align', align);
    }
  } catch (e) {
    /* storage unavailable: defaults apply */
  }
})();
