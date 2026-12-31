// The game API, and how this service names itself to it.

export const GAME_API = 'https://api2.warera.io/trpc';

// The game API 403s on an empty User-Agent, and the client's own UA is
// not forwarded (it identifies the player's browser, not this service).
export const UPSTREAM_UA = 'warera-tools-proxy (+https://github.com/hawtre/warera-tools-ireland)';
