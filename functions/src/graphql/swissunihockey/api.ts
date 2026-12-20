/* eslint-disable max-len */
/* eslint-disable @typescript-eslint/no-explicit-any */
/* global URL, URLSearchParams, Response */
// Client für die Swiss Unihockey API.
//
// Swiss Unihockey hat die frei zugängliche API unter
// https://api-v2.swissunihockey.ch/api/... abgeschaltet. Die gleichen
// Endpunkte (gleiches Antwortformat) liegen jetzt unter
// https://office.swissunihockey.ch/api/legacy/... und verlangen ein
// auth_token. Das Token wird mit dem Partner-API-Key und dem Secret über
// POST /api/legacy/bo/session/auth erzeugt und als URL-Parameter
// `auth_token` an jede Anfrage gehängt.
// Doku: https://office.swissunihockey.ch/api/legacy/doc
import {logger} from 'firebase-functions';
import {defineSecret} from 'firebase-functions/params';

export const swissunihockeyApiKey = defineSecret('SWISSUNIHOCKEY_API_KEY');
export const swissunihockeyApiSecret = defineSecret('SWISSUNIHOCKEY_API_SECRET');

const BASE_URL = 'https://office.swissunihockey.ch/api/legacy';
const AUTH_URL = BASE_URL + '/bo/session/auth';

// Die Doku nennt keine Gültigkeitsdauer des Tokens. Wir verwenden es
// höchstens eine Stunde lang und holen bei einem 401 sofort ein neues.
const TOKEN_MAX_AGE_MS = 60 * 60 * 1000;

let cachedToken: string | null = null;
let cachedTokenAt = 0;
let pendingToken: Promise<string> | null = null;

function findAuthToken(body: any): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  if (typeof body.auth_token === 'string' && body.auth_token) return body.auth_token;
  for (const value of Object.values(body)) {
    const token = findAuthToken(value);
    if (token) return token;
  }
  return undefined;
}

async function requestToken(): Promise<string> {
  const apiKey = swissunihockeyApiKey.value();
  const secret = swissunihockeyApiSecret.value();
  if (!apiKey || !secret) {
    throw new Error('Swiss Unihockey API: Secrets SWISSUNIHOCKEY_API_KEY und SWISSUNIHOCKEY_API_SECRET sind nicht gesetzt');
  }

  // eslint-disable-next-line no-undef
  const response = await fetch(AUTH_URL, {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({api_key: apiKey, secret: secret}).toString(),
  });
  const text = await response.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const token = findAuthToken(body);
  if (!response.ok || !token) {
    logger.error(`Swiss Unihockey auth failed: ${response.status} ${text.substring(0, 200)}`);
    throw new Error(`Swiss Unihockey API authentication failed: ${response.status} ${response.statusText}`);
  }
  return token;
}

async function getToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedToken && Date.now() - cachedTokenAt < TOKEN_MAX_AGE_MS) {
    return cachedToken;
  }
  // Gleichzeitige Anfragen teilen sich eine einzige Anmeldung.
  if (!pendingToken) {
    pendingToken = requestToken()
        .then((token) => {
          cachedToken = token;
          cachedTokenAt = Date.now();
          return token;
        })
        .finally(() => {
          pendingToken = null;
        });
  }
  return pendingToken;
}

function buildUrl(path: string, token: string): string {
  const url = new URL(BASE_URL + (path.startsWith('/') ? path : '/' + path));
  url.searchParams.set('auth_token', token);
  return url.toString();
}

/**
 * Ruft einen Endpunkt der Swiss Unihockey API auf.
 * @param {string} path Pfad wie früher unter /api, z.B. `/teams?mode=by_club&club_id=1`
 * @return {Promise<Response>} die Antwort der API
 */
export async function suhFetch(path: string): Promise<Response> {
  let token = await getToken();
  // eslint-disable-next-line no-undef
  let response = await fetch(buildUrl(path, token));
  if (response.status === 401) {
    // Token abgelaufen oder ungültig: einmal neu anmelden und wiederholen.
    token = await getToken(true);
    // eslint-disable-next-line no-undef
    response = await fetch(buildUrl(path, token));
  }
  if (!response.ok) {
    logger.error(`Swiss Unihockey API ${path} failed: ${response.status} ${response.statusText}`);
  }
  return response;
}
