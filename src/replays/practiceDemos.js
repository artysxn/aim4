// ---------------------------------------------------------------------------
// src/replays/practiceDemos.js
// The browser's side of server/replays/practiceDemos.js: Map Practice duel
// matches kept as demos, apart from the replay library.
//
// A practice demo's id is `pd-` and 16 hex, and its round files end in
// `~pd-…`, so api.js can send the viewer's requests for one straight here
// without asking the library first.
// ---------------------------------------------------------------------------

import { viewerHref } from './shared/viewerLink.js';

const BASE = '/api/practicedemos';
export const PRACTICE_DEMO_ID = /^pd-[0-9a-f]{16}$/;
const PRACTICE_FILE = /~pd-[0-9a-f]{16}(?:\.(?:json|bin))?$/;

export const isPracticeDemoId = (id) => PRACTICE_DEMO_ID.test(String(id || ''));
export const isPracticeFile = (file) => PRACTICE_FILE.test(String(file || ''));

async function ask(url, init) {
  const res = await fetch(url, { credentials: 'include', ...init });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
  return body;
}

/** `{ demos, unsaved, writable }`: saved ones, and the last match if it was not saved. */
export function listPracticeDemos() {
  return ask(BASE);
}

/**
 * Store a finished match. Unsaved, it is the one "last match" there is: the
 * server drops any other unsaved one.
 *
 * @param {Uint8Array} bytes  an .aim4replay package
 */
export function uploadPracticeDemo(bytes, { save = false } = {}) {
  return ask(`${BASE}${save ? '?save=1' : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes
  });
}

export function savePracticeDemo(id) {
  return ask(`${BASE}/${encodeURIComponent(id)}/save`, { method: 'POST' });
}

/** Drop an unsaved match (never a saved one). */
export function discardPracticeDemo(id) {
  if (!isPracticeDemoId(id)) return Promise.resolve(null);
  return ask(`${BASE}/${encodeURIComponent(id)}/discard`, { method: 'POST' }).catch(() => null);
}

export function deletePracticeDemo(id) {
  return ask(`${BASE}/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export const practiceDemoUrl = (id) => `${BASE}/demos/${encodeURIComponent(id)}`;
export const practicePackageUrl = (id) => `${BASE}/demos/${encodeURIComponent(id)}/package`;
export const practiceRoundUrl = (file) => `${BASE}/rounds/${encodeURIComponent(file)}`;

/** The whole match in the demo viewer, opened in 3D. */
export function practiceViewerHref(id) {
  const href = viewerHref({ demoId: id, whole: true });
  return `${href}${href.includes('?') ? '&' : '?'}v=3d`;
}
