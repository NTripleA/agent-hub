/**
 * One-time Telegram setup: after you message your bot once, prints the chat ids
 * it has seen, to put in TELEGRAM_CHAT_ID. Reads TELEGRAM_BOT_TOKEN from
 * hub-helper's .env; prints no token.   npm run telegram:chat-id
 */
import fs from 'node:fs';
import path from 'node:path';

import dotenv from 'dotenv';

import { PACKAGE_DIR } from './config.js';

const envFile = path.join(PACKAGE_DIR, '.env');
const token = process.env.TELEGRAM_BOT_TOKEN ?? (fs.existsSync(envFile) ? dotenv.parse(fs.readFileSync(envFile)).TELEGRAM_BOT_TOKEN : undefined);
if (!token) {
  console.error(`Set TELEGRAM_BOT_TOKEN in ${envFile} first (from @BotFather).`);
  process.exit(1);
}
const response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
if (!response || !response.ok) {
  console.error(`Telegram answered ${response ? `HTTP ${response.status}` : 'nothing'}; check the bot token.`);
  process.exit(1);
}
const body = (await response.json()) as { result?: Array<{ message?: { chat?: { id: number; type: string; username?: string; first_name?: string } } }> };
const chats = new Map<number, string>();
for (const update of body.result ?? []) {
  const chat = update.message?.chat;
  if (chat) {
    chats.set(chat.id, `${chat.type}${chat.username ? ` @${chat.username}` : ''}${chat.first_name ? ` (${chat.first_name})` : ''}`);
  }
}
if (chats.size === 0) {
  console.log('No messages yet. Send your bot any message in Telegram, then run this again.');
} else {
  for (const [id, label] of chats) {
    console.log(`TELEGRAM_CHAT_ID=${id}    # ${label}`);
  }
}
