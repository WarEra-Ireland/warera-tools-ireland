// The builds there are, and each one's manifest.json.
const config = require('./config.cjs');

// updatesItself: the browser fetches newer versions. Where it doesn't, the
// extension asks the site and says so.
const BUILDS = {
  firefox: { browser: 'Firefox', updatesItself: true },
  chrome: { browser: 'Chrome', updatesItself: false },
  // Firefox's, for Mozilla's add-on store: the store updates it, and refuses
  // an address for updates of our own.
  store: { browser: 'Firefox', updatesItself: true },
};

// `server` is the tools' server, without a slash at its end.
function manifest(build, version, server) {
  const game = [`${config.game}*`];
  const common = {
    manifest_version: 3,
    name: config.name,
    version,
    description: config.description,
    homepage_url: config.website,
    permissions: ['storage'],
    host_permissions: [`${server}/*`],
    web_accessible_resources: [{ resources: ['frame.html', 'options.html', 'gear/*.webp'], matches: game }],
    options_ui: { page: 'options.html' },
  };
  const contentScripts = [
    // The page's own world first: it goes under the game's fetch before the game's scripts start.
    { matches: game, js: ['page.js'], run_at: 'document_start', world: 'MAIN' },
    { matches: game, js: ['content.js'], run_at: 'document_start' },
    { matches: [`${config.website}*`], js: ['site-link.js'], run_at: 'document_start' },
  ];
  const button = icon => ({ default_title: config.shortName, default_icon: icon, default_popup: 'options.html' });

  if (build === 'chrome') {
    return {
      ...common,
      key: config.fixed.chromeKey,
      minimum_chrome_version: config.oldest.chrome,
      icons: { 16: 'icon-16.png', 32: 'icon-32.png', 48: 'icon-48.png', 128: 'icon-128.png' },
      background: { service_worker: 'service-worker.js' },
      content_scripts: contentScripts,
      content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
      action: button({ 16: 'icon-16.png', 32: 'icon-32.png' }),
    };
  }
  return {
    ...common,
    icons: { 48: 'icon.svg', 96: 'icon.svg' },
    browser_specific_settings: {
      gecko: {
        id: config.fixed.firefoxId,
        strict_min_version: config.oldest.firefox,
        data_collection_permissions: { required: ['websiteContent'] },
        ...(build === 'store' ? {} : { update_url: config.fixed.firefoxUpdates }),
      },
      gecko_android: { strict_min_version: config.oldest.firefoxAndroid },
    },
    background: { scripts: ['sites.js', 'background.js'] },
    content_scripts: contentScripts,
    content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'" },
    action: button('icon.svg'),
  };
}

module.exports = { BUILDS, manifest };
