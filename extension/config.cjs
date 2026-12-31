// The extension's settings: what to change for another version of a tool, a
// browser or an address. The build, the manifests, signing and the site's
// deploy all read them here.

// The tools' website, and its page for the extension: where it is installed
// from and where Chrome's build looks for a newer version.
const website = 'https://we.hawtre.net/';
const installPage = `${website}extension/`;

module.exports = {
  name: "War Era tools · An Irish player's toolkit",
  shortName: 'Irish tools',
  description: "The Irish tools inside the game's own pages: your loot, employees, fighting builds and bars, on the real employee model.",

  website,
  installPage,
  // The game's pages, where the tools run.
  game: 'https://app.warera.io/',
  // The tools' server is WORKER_PROD in js/shared.js, which the site uses too.

  // The oldest browsers it runs in. Firefox: the manifest's list of what the
  // extension collects. Chrome: content scripts in the page's own world.
  oldest: { firefox: '140.0', firefoxAndroid: '142.0', chrome: '111' },

  // Mozilla's tool that signs the extension and runs it on a phone.
  webExt: 'web-ext@10.10.0',

  // Never change these: installed copies hang on them.
  fixed: {
    // Mozilla knows the add-on, and Firefox keeps its settings, by this.
    firefoxId: 'irish-tools@we.hawtre.net',
    // A copy looks for updates at the address it was installed with.
    firefoxUpdates: 'https://we.hawtre.net/extension/updates.json',
    // Chrome makes the extension's id from this, and keeps its settings by
    // it. It is the public half of a key; nothing is signed with the other.
    chromeKey: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA5OUsfxbym6l8T752G9K9Y5x1Q07cWjU0W28Me2buJmlFEtM7w1xmC+9IVDZRokemZv4n92lHFxOMNEiFhSpoxLbYgbUumkLFjuUD1IRjGt40TE9GvGgFOhINlbeZ6LM7PZhlIE/XD0qmC38Is2zW7DqbSiWXd8bwuIJx/Vn25WEMiZ8qFKdwPhIUEv1VCRQId+nbAyETi9tXtWNtdhc3zjrXSVedwqVSYn9OMQbLdF+RIqgFlrqv3Ji/JAfdqsLyMDRqnEALeDnfVqvssUDwUTRADT2lK2bsYVcIPR9A0SmblVFwmw83fY/jZo9fW+6sZD5FRburBs97pmUcuBfUPwIDAQAB',
  },
};
