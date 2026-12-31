/*
 *  A FAILURE TO START, AND A WAY TO WATCH THE START
 *  A failure is shown on the page itself, since a phone has no console to
 *  look in: a line at the foot of the page with the script's version and
 *  what went wrong, which a tap takes away.
 *
 *  With irish-debug in the page's address (app.warera.io/?irish-debug) the
 *  script also says how far it got, in the browser's own message boxes,
 *  which no page layout can hide: once as it starts, once after it has
 *  drawn its tab, with where the tab sits and what lies over it.
 *
 *  Both stand apart from everything else in the script, so they still work
 *  when the rest could not be set up.
 */
// Read as the script starts: the game rewrites its address later.
const WATCHED = /[?&#]irish-debug\b/.test(location.href);
function startNote(text) {
  if (WATCHED) alert(`Irish tools ${SCRIPT_VERSION}\n${text}`);
}
function startFailed(error) {
  const show = () => {
    const box = document.createElement('div');
    box.textContent = `Irish tools ${SCRIPT_VERSION} could not start: ${error?.message || error}`;
    box.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:2147483000;padding:8px 10px;border-radius:6px;'
      + 'background:#371313;border:1px solid #943437;color:#F6A7A4;font:600 12px/1.3 system-ui,sans-serif;';
    box.addEventListener('click', () => box.remove());
    document.body.append(box);
  };
  if (document.body) show();
  else document.addEventListener('DOMContentLoaded', show, { once: true });
}
startNote(`started · page ${document.readyState} · body ${document.body ? 'yes' : 'not yet'}`);
