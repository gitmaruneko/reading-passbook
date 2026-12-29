if (document.body.hasAttribute('data-demo')) {
  const {createDemo} = await import('./demo.mjs');
  window.passbookBeta = createDemo(window,document);
} else {
  const {createBeta} = await import('./session.mjs');
  window.passbookBeta = createBeta(window,document);
}
await import('./app.js');
