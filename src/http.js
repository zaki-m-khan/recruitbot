/**
 * HTTP client tuned for polite high-frequency polling of public ATS job boards.
 *
 * The whole system depends on being able to poll ~50 boards every 60s without
 * getting rate-limited or IP-banned (a ban defeats the entire purpose). Three
 * things make that safe:
 *   1. Conditional GET. Every source that returns an ETag gets `If-None-Match`
 *      on the next poll; a 304 costs ~0 bytes and skips JSON parsing entirely.
 *      Verified working on Greenhouse, Ashby and raw.githubusercontent.
 *   2. Per-host concurrency caps, so 200 Greenhouse boards don't open 200 sockets.
 *   3. Honouring 429/Retry-After with a host-wide cooldown, plus backoff on 5xx.
 *
 * undici (Node's built-in fetch) negotiates and decompresses gzip/br for us, so
 * there is no manual content-encoding handling here.
 */

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

/** Minimal counting semaphore. */
class Semaphore {
  #max;
  #active = 0;
  #queue = [];

  constructor(max) {
    this.#max = max;
  }

  async acquire() {
    if (this.#active < this.#max) {
      this.#active++;
      return;
    }
    await new Promise((resolve) => this.#queue.push(resolve));
    this.#active++;
  }

  release() {
    this.#active--;
    const next = this.#queue.shift();
    if (next) next();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Thrown for non-retryable and exhausted-retry HTTP failures alike. */
export class HttpError extends Error {
  constructor(message, { status = 0, url = '', retryable = false } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
    this.retryable = retryable;
  }
}

export class HttpClient {
  /**
   * @param {object}  opts
   * @param {object=} opts.store      Store instance; persists ETags across restarts.
   * @param {number=} opts.maxPerHost Concurrent requests allowed per hostname.
   * @param {number=} opts.timeoutMs  Per-attempt timeout.
   * @param {number=} opts.retries    Retry attempts for transient failures.
   */
  constructor({ store = null, maxPerHost = 4, timeoutMs = 25_000, retries = 2, userAgent = DEFAULT_UA } = {}) {
    this.store = store;
    this.maxPerHost = maxPerHost;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.userAgent = userAgent;
    /** @type {Map<string, Semaphore>} */
    this.semaphores = new Map();
    /** @type {Map<string, number>} hostname -> epoch ms until which we must not send */
    this.cooldowns = new Map();
    /** In-memory ETag cache, hydrated lazily from the store. */
    this.etags = new Map();
  }

  #semaphoreFor(hostname) {
    let s = this.semaphores.get(hostname);
    if (!s) {
      s = new Semaphore(this.maxPerHost);
      this.semaphores.set(hostname, s);
    }
    return s;
  }

  #getEtag(key) {
    if (!key) return null;
    if (this.etags.has(key)) return this.etags.get(key);
    const stored = this.store?.getEtag(key) ?? null;
    this.etags.set(key, stored);
    return stored;
  }

  #setEtag(key, etag) {
    if (!key) return;
    this.etags.set(key, etag);
    this.store?.setEtag(key, etag);
  }

  /**
   * Fetch and parse JSON, with conditional-GET support.
   *
   * @returns {Promise<{status:number, json:any, notModified:boolean, ms:number}>}
   *   `notModified` is true when the server returned 304; `json` is then null and
   *   the caller should skip processing entirely.
   */
  async fetchJson(url, { method = 'GET', body = null, etagKey = null, headers = {} } = {}) {
    const { hostname } = new URL(url);
    const sem = this.#semaphoreFor(hostname);
    const started = Date.now();

    await sem.acquire();
    try {
      // Respect a host-wide cooldown set by a previous 429.
      const until = this.cooldowns.get(hostname) ?? 0;
      const wait = until - Date.now();
      if (wait > 0) await sleep(Math.min(wait, 60_000));

      let lastErr = null;

      for (let attempt = 0; attempt <= this.retries; attempt++) {
        if (attempt > 0) {
          // Exponential backoff with jitter, so retries across many sources
          // don't re-synchronise into a second thundering herd.
          const backoff = 500 * 2 ** (attempt - 1);
          await sleep(backoff + Math.random() * backoff);
        }

        const reqHeaders = {
          'User-Agent': this.userAgent,
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'en-US,en;q=0.9',
          // undici injects `cache-control: no-cache` + `pragma: no-cache` into
          // every fetch. Lever and SmartRecruiters are Express apps, and
          // Express's `fresh()` explicitly refuses to answer 304 when the
          // request carries no-cache — so with undici's defaults those boards
          // return a full body on every single poll (Lever/Palantir is 5.8 MB,
          // uncompressed, every 60s). Overriding both headers restores 304s.
          // Verified: 5,829,231 bytes -> 0 bytes.
          'Cache-Control': 'max-age=0',
          Pragma: '',
          ...headers,
        };
        if (body) reqHeaders['Content-Type'] = 'application/json';

        const cachedEtag = this.#getEtag(etagKey);
        if (cachedEtag) reqHeaders['If-None-Match'] = cachedEtag;

        let res;
        try {
          res = await fetch(url, {
            method,
            headers: reqHeaders,
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(this.timeoutMs),
            redirect: 'follow',
          });
        } catch (err) {
          // Network error / timeout / DNS — always worth retrying.
          lastErr = new HttpError(`${err.name}: ${err.message}`, { url, retryable: true });
          continue;
        }

        if (res.status === 304) {
          return { status: 304, json: null, notModified: true, ms: Date.now() - started };
        }

        if (res.status === 429) {
          const retryAfter = Number(res.headers.get('retry-after')) || 60;
          // Cool the whole host down, not just this URL: the limit is per-IP.
          this.cooldowns.set(hostname, Date.now() + retryAfter * 1000);
          lastErr = new HttpError(`429 rate limited (retry-after ${retryAfter}s)`, {
            status: 429,
            url,
            retryable: true,
          });
          await sleep(Math.min(retryAfter * 1000, 60_000));
          continue;
        }

        if (res.status >= 500) {
          lastErr = new HttpError(`upstream ${res.status}`, { status: res.status, url, retryable: true });
          continue;
        }

        if (!res.ok) {
          // 4xx other than 429: the board is gone or the tenant slug is wrong.
          // Not retryable — the caller should disable this source.
          throw new HttpError(`HTTP ${res.status}`, { status: res.status, url, retryable: false });
        }

        const etag = res.headers.get('etag');
        const text = await res.text();

        let json;
        try {
          json = JSON.parse(text);
        } catch {
          throw new HttpError(`response was not JSON (${text.slice(0, 80)})`, {
            status: res.status,
            url,
            retryable: false,
          });
        }

        // Only store the ETag after a successful parse, so a corrupt-but-200
        // response can't poison the cache into permanent 304s.
        if (etag && etagKey) this.#setEtag(etagKey, etag);

        return { status: res.status, json, notModified: false, ms: Date.now() - started };
      }

      throw lastErr ?? new HttpError('request failed', { url, retryable: true });
    } finally {
      sem.release();
    }
  }

  /** Fetch raw text (used by the apmlist discovery scraper). */
  async fetchText(url, { headers = {} } = {}) {
    const { hostname } = new URL(url);
    const sem = this.#semaphoreFor(hostname);
    await sem.acquire();
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': this.userAgent, ...headers },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new HttpError(`HTTP ${res.status}`, { status: res.status, url });
      return await res.text();
    } finally {
      sem.release();
    }
  }
}
