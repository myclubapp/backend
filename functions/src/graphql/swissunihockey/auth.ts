/* eslint-disable max-len */
/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Swiss Unihockey API (office.swissunihockey.ch/api/legacy) – Authentifizierung
 *
 * Seit der Migration vom alten api-v2.swissunihockey.ch verlangt swiss unihockey
 * einen API-Key. Mit api_key + secret wird via /bo/session/auth ein auth_token
 * erzeugt, der bei jedem Request als URL-Parameter mitgegeben wird.
 * Doku: https://office.swissunihockey.ch/api/legacy/doc
 *
 * Analog zu Handball werden die Zugangsdaten pro Verein im Google Secret Manager
 * abgelegt (Verein = swiss-unihockey-Club-ID, ohne "su-"-Präfix):
 *   SWISSUNIHOCKEY_SU_<clubId>_API_KEY
 *   SWISSUNIHOCKEY_SU_<clubId>_SECRET
 *
 * Für Abfragen ohne Vereinsbezug (Clubliste, Saisons) bzw. als Fallback wird der
 * Partner-Key von myclub verwendet:
 *   SWISSUNIHOCKEY_API_KEY
 *   SWISSUNIHOCKEY_SECRET
 */
import {logger} from 'firebase-functions';
import {google} from 'googleapis';
import {URL, URLSearchParams} from 'node:url';
import {Buffer} from 'node:buffer';

export const SWISSUNIHOCKEY_API_BASE = 'https://office.swissunihockey.ch/api/legacy';

// auth_token-Lebensdauer ist nicht dokumentiert: konservativ cachen, bei 401 neu holen.
const TOKEN_TTL_MS = 50 * 60 * 1000;
// Secrets kurz cachen, damit nicht jeder Request den Secret Manager abfragt.
const SECRET_TTL_MS = 10 * 60 * 1000;

interface Credentials {
  apiKey: string;
  secret: string;
  source: string; // für Logging, nie den Key selbst loggen
}

export class SwissunihockeyApiKeyMissingError extends Error {
  constructor(clubId?: string) {
    super(clubId ?
      `Kein swiss unihockey API-Key für Verein ${clubId} hinterlegt (SWISSUNIHOCKEY_SU_${clubId}_API_KEY / _SECRET) und kein Partner-Key (SWISSUNIHOCKEY_API_KEY / _SECRET) vorhanden.` :
      'Kein swiss unihockey Partner-Key hinterlegt (SWISSUNIHOCKEY_API_KEY / SWISSUNIHOCKEY_SECRET).');
    this.name = 'SwissunihockeyApiKeyMissingError';
  }
}

const secretCache = new Map<string, {value: string | null; expires: number}>();
const tokenCache = new Map<string, {token: string; expires: number}>();

function normalizeClubId(clubId?: string | number | null): string | undefined {
  if (clubId === undefined || clubId === null || clubId === '') return undefined;
  return String(clubId).replace(/^su-/, '');
}

/**
 * Liest ein Secret. Zuerst aus process.env (an die Function gebundene Secrets,
 * Emulator, .secret.local), danach direkt aus dem Secret Manager. Damit
 * funktionieren auch pro Verein angelegte Secrets, ohne dass jede Function
 * neu deployed werden muss.
 */
async function readSecret(name: string): Promise<string | null> {
  if (process.env[name]) return process.env[name] as string;

  const cached = secretCache.get(name);
  if (cached && cached.expires > Date.now()) return cached.value;

  let value: string | null = null;
  const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
  if (projectId) {
    try {
      const auth = new google.auth.GoogleAuth({scopes: ['https://www.googleapis.com/auth/cloud-platform']});
      const secretmanager = google.secretmanager({version: 'v1', auth});
      const res = await secretmanager.projects.secrets.versions.access({
        name: `projects/${projectId}/secrets/${name}/versions/latest`,
      });
      const data = res.data.payload?.data;
      value = data ? Buffer.from(data, 'base64').toString('utf8').trim() : null;
    } catch (error: any) {
      if (error?.code !== 404) {
        logger.warn(`Secret ${name} konnte nicht gelesen werden: ${error?.message || error}`);
      }
      value = null;
    }
  }
  secretCache.set(name, {value, expires: Date.now() + SECRET_TTL_MS});
  return value;
}

async function readCredentials(prefix: string, source: string): Promise<Credentials | null> {
  const [apiKey, secret] = await Promise.all([
    readSecret(`${prefix}_API_KEY`),
    readSecret(`${prefix}_SECRET`),
  ]);
  if (apiKey && secret) return {apiKey, secret, source};
  return null;
}

/**
 * Zugangsdaten für einen Verein ermitteln: Vereins-Key, sonst Partner-Key.
 */
export async function getSwissunihockeyCredentials(clubId?: string | number | null): Promise<Credentials> {
  const id = normalizeClubId(clubId);
  if (id) {
    const clubCredentials = await readCredentials(`SWISSUNIHOCKEY_SU_${id}`, `club ${id}`);
    if (clubCredentials) return clubCredentials;
  }
  const partnerCredentials = await readCredentials('SWISSUNIHOCKEY', 'partner');
  if (partnerCredentials) return partnerCredentials;
  throw new SwissunihockeyApiKeyMissingError(id);
}

/**
 * Hat der Verein (oder myclub als Partner) Zugangsdaten hinterlegt?
 */
export async function hasSwissunihockeyApiKey(clubId?: string | number | null): Promise<boolean> {
  try {
    await getSwissunihockeyCredentials(clubId);
    return true;
  } catch {
    return false;
  }
}

async function requestAuthToken(credentials: Credentials): Promise<string> {
  const body = new URLSearchParams({api_key: credentials.apiKey, secret: credentials.secret});
  // eslint-disable-next-line no-undef
  const response = await fetch(`${SWISSUNIHOCKEY_API_BASE}/bo/session/auth`, {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: body.toString(),
  });
  let json: any = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  const token = json?.auth_token || json?.data?.auth_token || json?.status?.auth_token || json?.token;
  if (!response.ok || !token) {
    const msg = json?.status?.msg || json?.message || response.statusText;
    throw new Error(`swiss unihockey Authentifizierung fehlgeschlagen (${credentials.source}): ${response.status} ${msg}`);
  }
  return token as string;
}

async function getAuthToken(credentials: Credentials, forceRefresh = false): Promise<string> {
  const cacheKey = credentials.apiKey;
  const cached = tokenCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expires > Date.now()) return cached.token;
  const token = await requestAuthToken(credentials);
  tokenCache.set(cacheKey, {token, expires: Date.now() + TOKEN_TTL_MS});
  return token;
}

/**
 * GET auf die swiss unihockey API mit auth_token.
 * @param {string} path z.B. "/teams/123" oder "/games?mode=club&club_id=1"
 * @param {string} clubId swiss-unihockey-Club-ID, dessen API-Key verwendet werden soll (optional)
 */
export async function swissunihockeyFetch(path: string, clubId?: string | number | null): Promise<any> {
  const credentials = await getSwissunihockeyCredentials(clubId);
  const buildUrl = (token: string) => {
    const url = new URL(SWISSUNIHOCKEY_API_BASE + (path.startsWith('/') ? path : '/' + path));
    url.searchParams.set('auth_token', token);
    return url.toString();
  };

  let token = await getAuthToken(credentials);
  // eslint-disable-next-line no-undef
  let response = await fetch(buildUrl(token));
  if (response.status === 401 || response.status === 403) {
    // Token abgelaufen -> einmal neu authentifizieren
    token = await getAuthToken(credentials, true);
    // eslint-disable-next-line no-undef
    response = await fetch(buildUrl(token));
  }
  return response;
}
