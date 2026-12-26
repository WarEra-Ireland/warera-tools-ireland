/* The router by its old name: a page kept from before it became
 * view-router.js still loads this one. The page has a new name for it because
 * GitHub's cache can answer with a router from before a deploy, whatever its
 * ?v= tag, and one from before the router loaded the tools leaves it blank. */
{
  const script = document.createElement('script');
  script.src = 'js/view-router.js';
  document.head.append(script);
}
