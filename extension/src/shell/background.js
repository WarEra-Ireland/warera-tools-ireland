// The extension's background, woken by a message from the content script:
// whether the browser lets the extension on the game's pages, reach the
// tools' server and on the tools' website. The frame in the game's page can't ask that in Firefox,
// and the content script can't anywhere. An event page in Firefox; Chrome's
// service worker loads it after sites.js.
(globalThis.browser || globalThis.chrome).runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.kind !== 'irish-tools:permissions') return undefined;
  Sites.granted().then(reply);
  return true;
});
