import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { atomic, setting, saveSetting } from './store.mjs';
import { BookingError } from './calendar.mjs';

const endpoint = 'https://oauth2.googleapis.com/token';

export function googleOAuth(db, { clientId, clientSecret, redirect }, secret, {
  scopes, tokenSetting, label, statePrefix = '', onConnect = () => {}, prepareTokens = (tokens) => tokens,
}) {
  const configured = Boolean(clientId && clientSecret);
  const key = createHash('sha256').update(secret).digest();
  let refreshing;
  const unavailable = () => new BookingError(503, `${label} access could not be verified. Reconnect or try again shortly.`);

  function seal(tokens) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    return Buffer.concat([nonce, cipher.update(JSON.stringify(tokens)), cipher.final(), cipher.getAuthTag()]).toString('base64');
  }

  function tokens() {
    const stored = setting(db, tokenSetting);
    if (!stored) return null;
    const packed = Buffer.from(stored, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(packed.subarray(12, -16)), decipher.final()]));
  }

  async function tokenRequest(parameters) {
    const response = await fetch(endpoint, {
      method:'POST',
      body:new URLSearchParams({ ...parameters, client_id:clientId, client_secret:clientSecret }),
      signal:AbortSignal.timeout(10_000),
    }).catch(() => { throw unavailable(); });
    if (!response.ok) throw unavailable();
    return response.json();
  }

  function startAuthorization() {
    if (!configured) throw new BookingError(503, 'Add the Google OAuth client ID and secret to the server configuration first.');
    const state = statePrefix + randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    db.prepare('DELETE FROM oauth_requests WHERE expires < ?').run(Date.now());
    db.prepare('INSERT INTO oauth_requests VALUES (?,?,?)').run(state, verifier, Date.now() + 600_000);
    const params = new URLSearchParams({
      client_id:clientId, redirect_uri:redirect, response_type:'code', access_type:'offline',
      prompt:'consent', scope:scopes.join(' '), state, code_challenge_method:'S256',
      code_challenge:createHash('sha256').update(verifier).digest('base64url'),
    });
    return 'https://accounts.google.com/o/oauth2/v2/auth?' + params;
  }

  async function finishAuthorization(state, code) {
    const request = atomic(db, () => {
      const row = db.prepare('SELECT * FROM oauth_requests WHERE state = ?').get(state);
      if (row) db.prepare('DELETE FROM oauth_requests WHERE state = ?').run(state);
      return row;
    });
    if (!request || request.expires < Date.now() || !code) {
      throw new BookingError(400, `${label} sign-in expired or was canceled. Connect again to continue.`);
    }
    const received = await tokenRequest({
      code, redirect_uri:redirect, code_verifier:request.verifier, grant_type:'authorization_code',
    });
    const granted = new Set((received.scope ?? '').split(' '));
    if (!received.refresh_token || !scopes.every((scope) => granted.has(scope))) {
      throw new BookingError(400, `Google did not grant the required ${label} permissions.`);
    }
    const prepared = await prepareTokens(received);
    atomic(db, () => {
      saveSetting(db, tokenSetting, seal({ ...prepared, expires:Date.now() + prepared.expires_in * 1000 }));
      onConnect();
    });
  }

  async function accessToken(forceRefresh = false) {
    const current = tokens();
    if (!configured || !current) throw unavailable();
    if (!forceRefresh && current.expires > Date.now() + 60_000) return current.access_token;
    if (refreshing?.refreshToken === current.refresh_token) return refreshing.promise;
    const pending = { refreshToken:current.refresh_token };
    pending.promise = (async () => {
      const updated = await tokenRequest({ grant_type:'refresh_token', refresh_token:current.refresh_token });
      if (tokens()?.refresh_token !== current.refresh_token) throw unavailable();
      const merged = { ...current, ...updated, expires:Date.now() + updated.expires_in * 1000 };
      saveSetting(db, tokenSetting, seal(merged));
      return merged.access_token;
    })().finally(() => { if (refreshing === pending) refreshing = null; });
    refreshing = pending;
    return pending.promise;
  }

  return { configured, startAuthorization, finishAuthorization, accessToken,
    connected:() => configured && Boolean(setting(db, tokenSetting)),
    tokenField:(name) => tokens()?.[name],
  };
}
