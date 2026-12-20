// Applies the saved light/dark choice before first paint (kept as a file because the CSP forbids inline scripts).
// Light is the default; the device's dark-mode setting is deliberately ignored. Only an explicit choice via the toggle switches to dark.
try { var t = localStorage.getItem('pn_theme'); document.documentElement.dataset.theme = (t === 'dark') ? 'dark' : 'light'; } catch (e) { document.documentElement.dataset.theme = 'light'; }
