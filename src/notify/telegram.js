/**
 * Telegram delivery.
 *
 * Two delivery shapes, chosen by lane rather than by importance:
 *   - Fast lane (direct ATS hit): one message per posting, sent immediately,
 *     with a tap-through Apply button. These are seconds old and worth
 *     interrupting for.
 *   - Slow lane (aggregator hit): a single batched digest. Those postings are
 *     already 30+ minutes stale by the time the aggregator commits them, so an
 *     instant ping buys nothing and just burns attention.
 *
 * Telegram's limits are real and unforgiving: ~30 messages/second globally and
 * roughly 20/minute to one chat, with a 4096-character cap per message. A busy
 * morning in peak season can easily produce a burst big enough to trip those,
 * so everything goes through a serialised queue with a minimum gap, digests are
 * chunked, and 429 `retry_after` is always honoured.
 */

const API = 'https://api.telegram.org';
const MAX_LEN = 4096;

/** Telegram's HTML parse mode only requires these three to be escaped. */
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function humanAge(ms) {
  if (ms == null || !Number.isFinite(ms)) return null;
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

export class Telegram {
  constructor({
    token,
    chatId,
    dryRun = false,
    // Operational chatter (health alarms, flood guard, daily summary) is off by
    // default: the phone is for job postings. Everything still lands in the log
    // and the dashboard; this only decides whether it also interrupts a human.
    statusNotices = false,
    minGapMs = 1100,
    logger = console,
  } = {}) {
    this.token = token;
    this.chatId = chatId;
    this.dryRun = dryRun;
    this.statusNotices = statusNotices;
    this.minGapMs = minGapMs;
    this.log = logger;
    this.chain = Promise.resolve(); // serialises all sends
    this.lastSentAt = 0;
  }

  get configured() {
    return Boolean(this.token && this.chatId) || this.dryRun;
  }

  /** Queue a call so sends never overlap and always respect the minimum gap. */
  #enqueue(fn) {
    const run = this.chain.then(async () => {
      const gap = this.minGapMs - (Date.now() - this.lastSentAt);
      if (gap > 0) await sleep(gap);
      try {
        return await fn();
      } finally {
        this.lastSentAt = Date.now();
      }
    });
    // Keep the chain alive even if one send rejects.
    this.chain = run.catch(() => {});
    return run;
  }

  async #call(method, payload, { attempt = 0 } = {}) {
    if (this.dryRun) {
      this.log.info(`[dry-run] ${method}: ${String(payload.text ?? '').slice(0, 160).replace(/\n/g, ' | ')}`);
      return { ok: true, dryRun: true };
    }

    const res = await fetch(`${API}/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });

    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      const wait = (body?.parameters?.retry_after ?? 5) * 1000;
      if (attempt >= 3) throw new Error(`telegram 429, gave up after ${attempt} retries`);
      this.log.warn(`telegram rate limited, waiting ${wait}ms`);
      await sleep(wait);
      return this.#call(method, payload, { attempt: attempt + 1 });
    }

    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false) {
      throw new Error(`telegram ${method} failed: ${res.status} ${body.description ?? ''}`);
    }
    return body;
  }

  /** Low-level send. `buttons` is an array of {text, url}. */
  sendMessage(text, { buttons = null, silent = false, preview = false } = {}) {
    const payload = {
      chat_id: this.chatId,
      text: text.length > MAX_LEN ? `${text.slice(0, MAX_LEN - 20)}\n…(truncated)` : text,
      parse_mode: 'HTML',
      disable_notification: silent,
      link_preview_options: { is_disabled: !preview },
    };
    if (buttons?.length) {
      payload.reply_markup = { inline_keyboard: [buttons.map((b) => ({ text: b.text, url: b.url }))] };
    }
    return this.#enqueue(() => this.#call('sendMessage', payload));
  }

  /**
   * One posting, sent immediately. `detectedAt` lets the message show true
   * end-to-end latency, which is the metric that justifies this whole system.
   */
  async sendPosting({ posting, evaluation, detectedAt = Date.now() }) {
    const lines = [
      `🚨 <b>${esc(posting.company)}</b>`,
      `<b>${esc(posting.title)}</b>`,
    ];
    if (posting.location) lines.push(`📍 ${esc(posting.location)}`);

    const meta = [];
    if (posting.postedAt) {
      const age = humanAge(detectedAt - posting.postedAt);
      if (age) meta.push(`posted ${age} ago`);
    }
    if (evaluation?.labels?.length) meta.push(evaluation.labels.join(' · '));
    if (evaluation?.newGrad) meta.push('🎓 new grad');
    if (meta.length) lines.push(`\n<i>${esc(meta.join(' — '))}</i>`);

    const buttons = [{ text: '⚡ Apply', url: posting.applyUrl || posting.url }];
    if (posting.applyUrl && posting.url && posting.applyUrl !== posting.url) {
      buttons.push({ text: 'Details', url: posting.url });
    }

    return this.sendMessage(lines.join('\n'), { buttons });
  }

  /**
   * Batched digest, highest-scoring first. Chunked to stay under Telegram's
   * 4096-character cap rather than being silently truncated by the API.
   */
  async sendDigest(items, { heading = 'New postings', silent = true } = {}) {
    if (!items.length) return;

    const sorted = [...items].sort((a, b) => (b.evaluation?.score ?? 0) - (a.evaluation?.score ?? 0));
    const rendered = sorted.map(({ posting, evaluation }, i) => {
      const loc = posting.location ? ` — ${esc(posting.location.slice(0, 40))}` : '';
      const tag = evaluation?.newGrad ? ' 🎓' : '';
      return (
        `${i + 1}. <a href="${esc(posting.applyUrl || posting.url)}">` +
        `${esc(posting.company)} — ${esc(posting.title)}</a>${loc}${tag}`
      );
    });

    const header = `📋 <b>${heading}</b> (${items.length})`;
    let buf = [header];
    let len = header.length;

    for (const line of rendered) {
      if (len + line.length + 1 > MAX_LEN - 100) {
        await this.sendMessage(buf.join('\n'), { silent });
        buf = [`${header} <i>cont.</i>`];
        len = buf[0].length;
      }
      buf.push(line);
      len += line.length + 1;
    }
    if (buf.length > 1) await this.sendMessage(buf.join('\n'), { silent });
  }

  /**
   * Operational message (health alarms, flood guard, daily summary).
   *
   * Suppressed unless `statusNotices` is on. The text is still logged, so the
   * information is never lost — it just stops competing with job alerts for
   * attention on the phone. Job postings never come through here.
   */
  sendNotice(text, { silent = true } = {}) {
    if (!this.statusNotices) {
      this.log.info(`status notice (not sent to Telegram): ${text.replace(/<[^>]+>/g, '').split('\n')[0]}`);
      return Promise.resolve();
    }
    return this.sendMessage(text, { silent });
  }

  /**
   * Look up the chat id from recent messages, so setup is "message your bot,
   * then run test-notify" rather than hunting for an id by hand.
   */
  async resolveChatId() {
    const res = await fetch(`${API}/bot${this.token}/getUpdates`, { signal: AbortSignal.timeout(20_000) });
    const body = await res.json();
    if (!body.ok) throw new Error(`getUpdates failed: ${body.description}`);
    const ids = [];
    for (const u of body.result ?? []) {
      const chat = u.message?.chat ?? u.channel_post?.chat ?? u.my_chat_member?.chat;
      if (chat?.id && !ids.some((x) => x.id === chat.id)) {
        ids.push({ id: chat.id, name: chat.username ?? chat.title ?? chat.first_name ?? '' });
      }
    }
    return ids;
  }
}
