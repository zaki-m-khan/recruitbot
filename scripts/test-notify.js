/**
 * Verify the Telegram wiring end to end.
 *
 * If TELEGRAM_CHAT_ID is blank it looks the id up from recent messages, so
 * setup is "message your bot, run this" rather than hunting for an id by hand.
 *
 * Usage: npm run test-notify
 */

import { loadSettings } from '../src/config.js';
import { Telegram } from '../src/notify/telegram.js';
import { makePosting } from '../src/normalize.js';
import { logger } from '../src/logger.js';

const settings = loadSettings();

if (!settings.telegramToken) {
  logger.error('TELEGRAM_BOT_TOKEN is not set.');
  logger.error('  1. Message @BotFather on Telegram and send /newbot');
  logger.error('  2. Put the token in .env as TELEGRAM_BOT_TOKEN');
  logger.error('  3. Send your new bot any message, then re-run this');
  process.exit(1);
}

let chatId = settings.telegramChatId;
const probe = new Telegram({ token: settings.telegramToken, chatId: chatId || '0', logger });

if (!chatId) {
  logger.info('TELEGRAM_CHAT_ID is blank — looking it up from recent messages…');
  const chats = await probe.resolveChatId();
  if (!chats.length) {
    logger.error('No recent chats found. Send your bot a message (any text), then re-run.');
    process.exit(1);
  }
  for (const c of chats) logger.info(`  found chat: ${c.id}  ${c.name}`);
  chatId = String(chats[0].id);
  logger.info(`Add this to .env:  TELEGRAM_CHAT_ID=${chatId}`);
}

const tg = new Telegram({ token: settings.telegramToken, chatId, logger });

// 1. A realistic instant alert, exactly as a real fast-lane hit would render.
const posting = makePosting({
  ats: 'greenhouse',
  tenant: 'anthropic',
  company: 'Anthropic',
  title: 'Product Manager, Safeguards Rare Harms',
  location: 'San Francisco, CA · New York, NY',
  url: 'https://job-boards.greenhouse.io/anthropic/jobs/5101378008',
  postedAt: Date.now() - 47_000,
  rawId: 'test-1',
});

await tg.sendPosting({
  posting,
  evaluation: { labels: ['Product / APM'], newGrad: true, score: 92 },
});
logger.info('sent: instant alert');

// 2. A batched digest, as the aggregator lane would send.
await tg.sendDigest(
  [
    {
      posting: makePosting({
        ats: 'simplify', tenant: 'newgrad', company: 'Scale AI',
        title: 'Forward Deployed Engineer, New Grad', location: 'San Francisco, CA',
        url: 'https://example.com/1', rawId: 'd1',
      }),
      evaluation: { score: 80, newGrad: true },
    },
    {
      posting: makePosting({
        ats: 'simplify', tenant: 'newgrad', company: 'Databricks',
        title: 'Data Scientist, University Graduate', location: 'Seattle, WA',
        url: 'https://example.com/2', rawId: 'd2',
      }),
      evaluation: { score: 74, newGrad: true },
    },
  ],
  { heading: 'New from SimplifyJobs', silent: true },
);
logger.info('sent: digest');

// 3. An operational notice.
await tg.sendNotice('✅ <b>job-radar</b> test complete — alerts, digests and notices all working.');
logger.info('sent: notice');
logger.info('Check your phone. If all three arrived, Telegram is configured correctly.');
