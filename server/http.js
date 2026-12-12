/** Shared Worker HTTP helpers (worker.js turns HttpError into a JSON { error } answer). */

export class HttpError extends Error {
  constructor(status, code, detail) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export function bearerToken(request) {
  const header = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : '';
}

export async function readJson(request) {
  return request.json().catch(() => ({}));
}

/** Firestore document ids we accept from clients: no slashes, no odd characters. */
export const DOC_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

export function requireDocId(value, code = 'bad_id') {
  const id = String(value ?? '').trim();
  if (!DOC_ID.test(id) || id === '.' || id === '..' || /^__.*__$/.test(id)) throw new HttpError(400, code);
  return id;
}
