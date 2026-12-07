// ---------------------------------------------------------------------------
// replays/viewer/view3dErrors.js
// What the 3D view was doing when it gave up or stopped moving, said plainly.
//
// "3D failed" alone tells nobody anything: the same words cover a browser
// without WebGPU, a map file the server would not send, a GPU that reset and
// a load that simply stopped. The view keeps a trace of its boot (which step,
// how far, every request that came back with an error) and turns it into a
// short report: the rows the panel shows, and a longer text to copy and send.
// ---------------------------------------------------------------------------

/** No step, byte or shader for this long during a boot is a stuck boot. */
export const STALL_MS = 45000;

/**
 * The boot's running record. `step` names what it is doing; `detail` is how
 * far that step has got ("120 / 193 MB"). Requests that come back 400 or worse
 * are kept while it runs.
 */
export function createBootTrace() {
  const t0 = performance.now();
  const startedAt = new Date();
  let step = 'Starting';
  let detail = '';
  let changedAt = t0;
  const steps = [];
  const failed = [];
  let observer = null;
  try {
    // An observer and not getEntriesByType: a map is hundreds of requests and
    // the resource buffer stops recording at 250.
    observer = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        const status = Number(e.responseStatus);
        if (status >= 400) failed.push(`${status} ${shortUrl(e.name)}`);
      }
    });
    observer.observe({ type: 'resource', buffered: false });
  } catch {
    observer = null;
  }
  return {
    startedAt,
    step(name) {
      if (name === step) return;
      step = name;
      detail = '';
      changedAt = performance.now();
      steps.push([name, Math.round(changedAt - t0)]);
    },
    detail(text) {
      const next = String(text || '');
      if (next === detail) return;
      detail = next;
      changedAt = performance.now();
    },
    get current() {
      return detail ? `${step} (${detail})` : step;
    },
    get idleMs() {
      return performance.now() - changedAt;
    },
    get elapsedMs() {
      return performance.now() - t0;
    },
    get steps() {
      return steps.slice();
    },
    get failedRequests() {
      return [...new Set(failed)];
    },
    stop() {
      observer?.disconnect();
      observer = null;
    }
  };
}

function shortUrl(u) {
  try {
    const x = new URL(u, location.href);
    return x.origin === location.origin ? x.pathname : `${x.host}${x.pathname}`;
  } catch {
    return String(u).slice(0, 160);
  }
}

/** "TypeError: Failed to fetch", or the message alone for a plain Error. */
export function errorText(err) {
  if (err == null || err === '') return 'Unknown error';
  if (typeof err === 'string') return err;
  const msg = err.message || String(err);
  const name = err.name && err.name !== 'Error' && !msg.startsWith(err.name) ? `${err.name}: ` : '';
  return `${name}${msg}`;
}

/** Put text on the clipboard; false when the browser would not. */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // No clipboard API (an insecure origin, an old browser): the old way.
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/** The likely cause behind an error's words, where they say enough to tell. */
const CAUSES = [
  [/no webgpu|navigator\.gpu|requestadapter|no (gpu )?adapter|webgpu is not/i, 'This browser could not start WebGPU. Turn on hardware acceleration, or try Chrome or Edge.'],
  [/device (was )?lost|gpu device|device is lost/i, 'The GPU stopped: a driver reset, sleep and wake, or the GPU ran out of memory.'],
  [/out of memory|allocation failed|oom|gpuoutofmemory/i, 'The browser or the GPU ran out of memory. Close other 3D tabs and try again.'],
  [/no pack for|manifest\.json/i, 'The server has no 3D files for this map.'],
  [/failed to fetch|networkerror|network error|load failed|net::err_|\berr_[a-z_]+/i, 'A map file did not download. The server may have stopped, or the connection dropped.'],
  [/aborted|abort/i, 'The load was cancelled before it finished.'],
  [/is v\d+; this build reads/i, 'The map files on the server are from another version of the site.'],
  [/no progress for/i, 'The load stopped moving. The step above is where it stopped.']
];

export function likelyCause(text, failedRequests = []) {
  for (const [re, cause] of CAUSES) if (re.test(text)) return cause;
  if (failedRequests.some((r) => /^5\d\d /.test(r))) return 'The server returned an error for a map file.';
  return '';
}

/** Which GPU path the renderer took, and the adapter it got. */
export function gpuSummary(renderer) {
  const backend = renderer?.backend;
  if (backend?.isWebGLBackend) return 'WebGL 2 (WebGPU was not available)';
  const info = backend?.adapter?.info || backend?.device?.adapterInfo || null;
  const name = [info?.vendor, info?.architecture, info?.description].filter(Boolean).join(' ').trim();
  if (backend) return `WebGPU${name ? `, ${name}` : ''}`;
  if (typeof navigator !== 'undefined' && !navigator.gpu) return 'No WebGPU in this browser';
  return 'WebGPU (not started)';
}

/**
 * The report for one failure.
 *
 * @param {object} args
 * @param {string} args.title
 * @param {unknown} args.error  what was thrown, or the reason given
 * @param {ReturnType<typeof createBootTrace>|null} args.trace
 * @param {object|null} [args.renderer]
 * @param {Array<[string, string]>} [args.where]  rows naming the demo and round
 * @returns {{ title: string, rows: Array<[string, string]>, text: string, message: string }}
 */
export function buildFailureReport({ title, error, trace, renderer = null, where = [] }) {
  const message = errorText(error);
  const requests = trace?.failedRequests || [];
  const cause = likelyCause(message, requests);
  const rows = [];
  if (trace) rows.push(['Step', trace.current]);
  rows.push(['Error', message]);
  if (cause) rows.push(['Likely cause', cause]);
  if (requests.length) rows.push(['Failed requests', requests.slice(-4).join(', ')]);
  rows.push(['GPU', gpuSummary(renderer)]);
  if (trace) rows.push(['After', `${(trace.elapsedMs / 1000).toFixed(1)} s`]);
  rows.push(...where.filter(([, v]) => v));

  const stack = typeof error === 'object' && error?.stack ? String(error.stack).split('\n').slice(0, 8).join('\n') : '';
  const lines = [title, ...rows.map(([k, v]) => `${k}: ${v}`)];
  if (requests.length > 4) lines.push(`All failed requests: ${requests.join(', ')}`);
  if (trace?.steps.length) lines.push(`Steps: ${trace.steps.map(([s, ms]) => `${s} at ${(ms / 1000).toFixed(1)} s`).join(', ')}`);
  if (stack) lines.push('', stack);
  lines.push(
    '',
    `Page: ${typeof location !== 'undefined' ? location.href : ''}`,
    `Browser: ${typeof navigator !== 'undefined' ? navigator.userAgent : ''}`,
    `Time: ${(trace?.startedAt || new Date()).toISOString()}`
  );
  return { title, rows, text: lines.join('\n'), message };
}
