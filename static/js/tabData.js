/* One transcription, shared by everything that draws it.
 *
 * The TAB lane and the fretboard are two views of the same notes, and the
 * first request for a track costs tens of seconds of pYIN. Letting each view
 * own its own fetch would mean two spinners, two copies that can disagree
 * after a re-analyse, and -- on a cold track -- two runs of the same
 * expensive analysis racing each other.
 *
 * So the fetch lives here, keyed by job, with in-flight requests shared. A
 * view asks for the notes; whoever asks second gets the same promise.
 */

const cache = new Map();     // jobId -> transcription
const inflight = new Map();  // jobId -> Promise
const listeners = new Set();

/** The notes for a job if we already have them, without asking for them. */
export function peek(jobId) {
  return (jobId && cache.get(jobId)) || null;
}

export function isLoading(jobId) {
  return !!jobId && inflight.has(jobId);
}

/** Notified as {jobId, status: "loading"|"ready"|"error", data, error}. */
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(event) {
  for (const fn of [...listeners]) {
    try {
      fn(event);
    } catch {
      // A broken listener must not take the others down with it.
    }
  }
}

/** Fetch (or reuse) the transcription. Rejects; callers handle their own UI. */
export function load(jobId, { refresh = false } = {}) {
  if (!jobId) return Promise.resolve(null);
  if (!refresh) {
    const have = cache.get(jobId);
    if (have) return Promise.resolve(have);
    const pending = inflight.get(jobId);
    if (pending) return pending;
  }

  const url = `/api/jobs/${encodeURIComponent(jobId)}/bass-tab.json${refresh ? "?refresh=true" : ""}`;
  const request = (async () => {
    emit({ jobId, status: "loading" });
    try {
      const res = await fetch(url);
      if (!res.ok) {
        const detail = await res.json().catch(() => null);
        throw new Error(detail?.detail || `HTTP ${res.status}`);
      }
      const data = await res.json();
      cache.set(jobId, data);
      emit({ jobId, status: "ready", data });
      return data;
    } catch (error) {
      emit({ jobId, status: "error", error });
      throw error;
    } finally {
      inflight.delete(jobId);
    }
  })();

  inflight.set(jobId, request);
  return request;
}

export function invalidate(jobId) {
  if (jobId) {
    cache.delete(jobId);
    inflight.delete(jobId);
  } else {
    cache.clear();
    inflight.clear();
  }
}

/** The note sounding at time `t`, and the ones coming next.
 *
 * Shared because "what is playing right now" is the question both views ask
 * every frame, and answering it by scanning the whole track each time is the
 * obvious thing that quietly costs a busy song thousands of comparisons per
 * second. The cursor only ever moves forward unless the playhead jumps back.
 */
export function makeCursor(notes) {
  let i = 0;
  return function at(t) {
    const list = notes || [];
    if (!list.length) return { current: null, upcoming: [] };
    if (i >= list.length || list[i].t > t) i = 0;      // seek backwards: restart
    while (i + 1 < list.length && list[i + 1].t <= t) i++;
    const here = list[i];
    const current = here && t >= here.t && t < here.t + here.d ? here : null;
    const from = current ? i + 1 : here && here.t > t ? i : i + 1;
    return { current, upcoming: list.slice(from, from + 3) };
  };
}
