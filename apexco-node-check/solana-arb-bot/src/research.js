import Exa from 'exa-js';

/**
 * WEB RESEARCH — the one place this bot asks the open web a question.
 *
 * The dashboard's "Web research" card sends a query here and renders what comes
 * back: title, source URL, publication date, author and — the part that makes
 * it useful on a trading dashboard — the passages from each page that actually
 * address the query. "Why did BONK move?" wants sentences from the reporting,
 * not a summary this bot invented.
 *
 * SERVER-ONLY. EXA_API_KEY is read from the environment inside this module and
 * never leaves the process: no browser-visible name (NEXT_PUBLIC_/VITE_/PUBLIC_),
 * nothing in the response, and src/public/ does not know Exa exists. exa-js is
 * imported here alone, and src/server.js loads this module lazily inside the
 * route — so a checkout that never ran `npm install` still boots the bot and
 * answers with the install command instead of dying at import time.
 *
 * Costs, deliberately: one search per submit, 5 results, `highlights` only.
 * Highlights are query-relevant passages (cheap); full page text is billed
 * separately and this feature never needs it.
 */

const DEFAULT_RESULTS = 5;
const MAX_RESULTS = 10; // a dashboard card renders a handful, not a research dump
const MAX_QUERY_CHARS = 400;

/** An error the route can hand straight to the card, with the status to answer. */
export class ResearchError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'ResearchError';
    this.status = status;
  }
}

function apiKey() {
  return String(process.env.EXA_API_KEY ?? '').trim();
}

/** True when a key is configured — the UI says so instead of failing a search. */
export function researchConfigured() {
  return Boolean(apiKey());
}

// One client per key: rebuilt when the key changes (a restart with a rotated
// key, or an env edit picked up by a supervisor), never cached across keys.
let client = null;
let clientKey = '';
function exa() {
  const key = apiKey();
  if (!key) {
    throw new ResearchError(
      'Web research is not configured — set EXA_API_KEY in .env (or the platform variables) and restart the bot.',
      503,
    );
  }
  if (!client || clientKey !== key) {
    client = new Exa(key);
    clientKey = key;
  }
  return client;
}

/**
 * Turn an exa-js/network failure into something the operator can act on.
 * 401 (bad key) deliberately becomes 502 here: the dashboard's own 401 handler
 * means "enter your DASH_TOKEN", and a wrong Exa key must not pop that screen.
 */
function asResearchError(err) {
  const status = Number(err?.statusCode ?? err?.status ?? err?.response?.status) || 0;
  if (status === 401) return new ResearchError('Exa rejected the API key (401) — check EXA_API_KEY in .env.', 502);
  if (status === 402) return new ResearchError('Exa credits are exhausted (402) — top up the Exa account, then search again.', 502);
  if (status === 429) return new ResearchError('Exa rate limit hit (429) — wait a moment and search again.', 429);
  const detail = String(err?.message ?? err).slice(0, 200);
  return new ResearchError(`Exa search failed${status ? ` (${status})` : ''}: ${detail}`, 502);
}

/**
 * One search. Query in; the fields the card shows out.
 * @param {unknown} rawQuery
 * @param {{ numResults?: number }} [options]
 * @returns {Promise<{ query: string, numResults: number, ms: number, results: Array<{title: string|null, url: string, publishedDate: string|null, author: string|null, highlights: string[]}> }>}
 */
export async function searchWeb(rawQuery, options = {}) {
  const query = String(rawQuery ?? '').trim();
  if (!query) throw new ResearchError('A search query is required.', 400);
  if (query.length > MAX_QUERY_CHARS) {
    throw new ResearchError(`That query is too long — keep it under ${MAX_QUERY_CHARS} characters.`, 400);
  }
  const asked = Math.trunc(Number(options.numResults));
  const numResults = Math.min(Math.max(Number.isFinite(asked) && asked > 0 ? asked : DEFAULT_RESULTS, 1), MAX_RESULTS);

  const started = Date.now();
  let response;
  try {
    response = await exa().search(query, { type: 'auto', numResults, contents: { highlights: true } });
  } catch (err) {
    // Our own "no key" / validation errors are already actionable — pass them
    // through instead of dressing them up as an Exa failure.
    throw err instanceof ResearchError ? err : asResearchError(err);
  }

  const results = (response?.results ?? []).map((r) => ({
    title: r?.title ?? null, // Exa may not know a title; the card falls back to the host
    url: String(r?.url ?? ''),
    publishedDate: r?.publishedDate ?? null,
    author: r?.author ?? null,
    highlights: (Array.isArray(r?.highlights) ? r.highlights : [])
      .filter((h) => typeof h === 'string' && h.trim())
      .slice(0, 3),
  })).filter((r) => r.url);

  return { query, numResults, ms: Date.now() - started, results };
}
