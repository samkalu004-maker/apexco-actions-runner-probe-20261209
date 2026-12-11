/**
 * Runtime request allowlist for the Solana-only paper release.
 *
 * Until the Devnet route-discovery and atomic simulation pipeline is complete,
 * only dashboard status reads and the event stream are exposed. All legacy
 * mutation surfaces, including non-API pool and webhook routes, fail closed.
 */
const READ_ONLY_GET_ROUTES = new Set([
  '/api/state',
  '/api/execution-mode',
]);

export function isSolanaOnlyApiRequestAllowed(method, pathname) {
  if (typeof pathname !== 'string') return false;
  if (pathname === '/mcp' || pathname === '/hooks/helius') return false;
  if (pathname === '/pool' || pathname.startsWith('/pool/')) return false;
  if (!pathname.startsWith('/api/')) return true;
  if (pathname === '/api/events') return method === 'GET';
  return method === 'GET' && READ_ONLY_GET_ROUTES.has(pathname);
}
