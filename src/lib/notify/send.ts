// Fan-out: send to every linked player, log every send (§7.2 cost/failure visibility).
import type { SupabaseClient } from '@supabase/supabase-js';
import { TelegramAdapter } from '@/lib/notify/channels';

export interface LinkedPlayer { id: string; name: string; telegram_chat_id: string | null }

export async function linkedPlayers(db: SupabaseClient): Promise<LinkedPlayer[]> {
  const { data } = await db.from('players').select('id,name,telegram_chat_id');
  return (data ?? []) as LinkedPlayer[];
}

function telegram(): TelegramAdapter | null {
  const t = process.env.TELEGRAM_BOT_TOKEN;
  return t ? new TelegramAdapter(t) : null;
}

async function log(db: SupabaseClient, playerId: string | null, channel: string, templateKey: string, payload: object, status: string, messageId?: string, error?: string) {
  await db.from('notifications').insert({
    player_id: playerId, channel, template_key: templateKey,
    payload, status, provider_message_id: messageId ?? null, error: error ?? null,
  });
}

/** Text to all linked chats (Telegram now; WhatsApp/Discord later behind the flag). */
export async function fanOutText(db: SupabaseClient, templateKey: string, text: string, buttons?: { id: string; title: string }[], opts: { urgent?: boolean } = {}): Promise<void> {
  const { quietNow, nextDigestAt } = await import('@/lib/notify/quiet');
  const quiet = !opts.urgent && (await quietNow(db).catch(() => false));
  const tg = telegram();
  for (const p of await linkedPlayers(db)) {
    if (quiet) {
      await db.from('message_queue').insert({ dest: `player:${p.id}`, template_key: templateKey, payload: { text }, not_before: nextDigestAt(new Date()).toISOString() });
      continue;
    }
    if (!p.telegram_chat_id || !tg) {
      await log(db, p.id, 'telegram', templateKey, { text }, 'SKIPPED', undefined, !tg ? 'no bot token' : 'player not linked');
      continue;
    }
    try {
      const r = await tg.send(p.telegram_chat_id, templateKey, { text, buttons });
      await log(db, p.id, 'telegram', templateKey, { text }, 'SENT', r.messageId);
    } catch (e) {
      await log(db, p.id, 'telegram', templateKey, { text }, 'FAILED', undefined, (e as Error).message);
    }
  }
}

/**
 * One DM. No ceiling, no quiet gating: the group ceiling exists to keep the
 * group readable, and a message to one person is nobody else's problem. The
 * template_key is deliberately not 'group', so these never count against it.
 * Returns false when that player has never linked a chat.
 */
export async function sendPlayer(
  db: SupabaseClient,
  playerId: string,
  templateKey: string,
  text: string,
  keyboard?: { text: string; callback_data?: string; url?: string }[][],
): Promise<boolean> {
  const { data } = await db.from('players').select('telegram_chat_id').eq('id', playerId).maybeSingle();
  const chatId = (data as { telegram_chat_id?: string } | null)?.telegram_chat_id;
  if (!chatId) {
    await log(db, playerId, 'telegram', templateKey, { text }, 'SKIPPED', undefined, 'player not linked');
    return false;
  }
  // sendHtml, NOT the adapter's send(): that one prefixes every message with
  // "*template_key*" and sends it as Markdown. Every DM built on top of this
  // uses the house HTML style, so <pre> would have rendered literally and an
  // unbalanced underscore in a club name would have failed the send outright.
  try {
    const id = await sendHtml(chatId, text, keyboard);
    await log(db, playerId, 'telegram', templateKey, { text }, id ? 'SENT' : 'FAILED', id ? String(id) : undefined, id ? undefined : 'sendMessage returned no id');
    return id !== null;
  } catch (e) {
    await log(db, playerId, 'telegram', templateKey, { text }, 'FAILED', undefined, (e as Error).message);
    return false;
  }
}

/** Standings PNG to all linked chats. fetchPng builds the image bytes. */
export async function fanOutPhoto(db: SupabaseClient, templateKey: string, caption: string, fetchPng: () => Promise<ArrayBuffer>): Promise<void> {
  const tg = telegram();
  let png: ArrayBuffer | null = null;
  for (const p of await linkedPlayers(db)) {
    if (!p.telegram_chat_id || !tg) {
      await log(db, p.id, 'telegram', templateKey, { caption }, 'SKIPPED', undefined, !tg ? 'no bot token' : 'player not linked');
      continue;
    }
    try {
      png = png ?? (await fetchPng());
      const r = await tg.sendPhoto(p.telegram_chat_id, caption, png);
      await log(db, p.id, 'telegram', templateKey, { caption }, 'SENT', r.messageId);
    } catch (e) {
      await log(db, p.id, 'telegram', templateKey, { caption }, 'FAILED', undefined, (e as Error).message);
    }
  }
}

/** One-tap approval request to Archit only, with inline Approve/Reject buttons. */
export async function notifyArchitApproval(db: SupabaseClient, approvalId: string, text: string): Promise<void> {
  const tg = telegram();
  const { data: archit } = await db.from('players').select('id,telegram_chat_id').eq('id', 'archit').single();
  const chatId = (archit as { telegram_chat_id?: string } | null)?.telegram_chat_id;
  if (!tg || !chatId) {
    await log(db, 'archit', 'telegram', 'result_approval_request', { text }, 'SKIPPED', undefined, !tg ? 'no bot token' : 'archit not linked');
    return;
  }
  try {
    const sent = await tg.send(chatId, 'result_approval_request', {
      text,
      buttons: [
        { id: `approve:${approvalId}`, title: 'Approve' },
        { id: `reject:${approvalId}`, title: 'Reject' },
      ],
    });
    await db.from('pending_approvals').update({ provider_message_id: sent.messageId }).eq('id', approvalId);
    await log(db, 'archit', 'telegram', 'result_approval_request', { text }, 'SENT', sent.messageId);
  } catch (e) {
    await log(db, 'archit', 'telegram', 'result_approval_request', { text }, 'FAILED', undefined, (e as Error).message);
  }
}

/** Pure: which scheduled fixtures need a 24h reminder right now. */
export function dueReminders(
  fixtures: { id: string; status: string; kickoff_utc: string | null; reminder_sent_at: string | null }[],
  nowMs: number,
): string[] {
  const DAY = 24 * 3600 * 1000;
  return fixtures
    .filter((f) => f.status === 'SCHEDULED' && !f.reminder_sent_at && f.kickoff_utc)
    .filter((f) => {
      const k = Date.parse(f.kickoff_utc as string);
      return k > nowMs && k - nowMs <= DAY;
    })
    .map((f) => f.id);
}

function botToken(): string | null {
  return process.env.TELEGRAM_BOT_TOKEN ?? null;
}

interface BotReply { ok?: boolean; result?: { message_id?: number; poll?: { id?: string } }; description?: string }

/** Raw Bot API reply, including the failure description. Telegram answers 400
 *  with a reason, and some of those reasons are not failures. */
async function botRaw(method: string, body: object): Promise<BotReply | null> {
  const t = botToken();
  if (!t) return null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${t}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return (await res.json()) as BotReply;
  } catch {
    return null;
  }
}

async function botCall(method: string, body: object): Promise<{ message_id?: number } | null> {
  const j = await botRaw(method, body);
  return j?.ok ? (j.result ?? null) : null;
}

export async function answerCallback(id: string, text?: string, alert = false): Promise<void> {
  await botCall('answerCallbackQuery', { callback_query_id: id, ...(text ? { text, show_alert: alert } : {}) });
}

/**
 * What an edit attempt told us. THREE answers, not two.
 *
 * 'unknown' is the one that matters. api.telegram.org times out from time to
 * time and botRaw turns that into null; a 429 or a 5xx looks much the same.
 * None of those mean the message is gone, but the old boolean collapsed them
 * into "false", and refreshPin reads false as "post a new pinned panel".
 * refreshPin runs every five minutes, so roughly 288 edits a day: even a one
 * percent blip rate is two or three brand-new pinned tables a day, at
 * irregular times, bypassing the daily ceiling and logged nowhere. That is
 * exactly what Archit was seeing on 13 and 14 December.
 *
 * The asymmetry decides the default: skipping a refresh costs nothing,
 * because another one follows in five minutes. Reposting wrongly is spam.
 * So anything short of Telegram actually saying the message is unreachable
 * is treated as "try again later".
 */
export type EditOutcome = 'edited' | 'gone' | 'unknown';

/** Telegram's ways of saying the message cannot be reached any more. */
const EDIT_GONE = /message to edit not found|message can't be edited|message_id_invalid|chat not found|bot was kicked|bot is not a member|have no rights to send|not enough rights/i;

/** Pure: a Telegram reply to editMessageText, classified. Tested. */
export function editOutcome(j: BotReply | null): EditOutcome {
  if (!j) return 'unknown';                 // network error — we learned nothing
  if (j.ok) return 'edited';
  const why = j.description ?? '';
  // The panel already says exactly this. Nothing to do, and nothing wrong.
  if (/not modified/i.test(why)) return 'edited';
  if (EDIT_GONE.test(why)) return 'gone';
  return 'unknown';                         // 429, 5xx, and anything new
}

/** Edit a bot message in place (approval outcome, pin refresh). Skips identical content. */
export async function editText(chatId: string | number, messageId: number, text: string, keyboard?: { text: string; callback_data?: string; url?: string }[][]): Promise<EditOutcome> {
  return editOutcome(await botRaw('editMessageText', {
    chat_id: chatId, message_id: messageId, text: text.slice(0, 4000), parse_mode: 'HTML',
    ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  }));
}

export async function pinMessage(chatId: string | number, messageId: number): Promise<void> {
  await botCall('pinChatMessage', { chat_id: chatId, message_id: messageId, disable_notification: true });
}

export async function sendHtml(chatId: string | number, text: string, keyboard?: { text: string; callback_data?: string; url?: string }[][]): Promise<number | null> {
  const r = await botCall('sendMessage', {
    chat_id: chatId, text: text.slice(0, 4000), parse_mode: 'HTML',
    ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  });
  return r?.message_id ?? null;
}

/**
 * A poll in the group. is_anonymous MUST be false: an anonymous poll still
 * delivers poll_answer updates, but without a user on them, so there is
 * nobody to credit and the whole league is unattributable.
 */
export async function sendPoll(chatId: string | number, question: string, options: string[]): Promise<{ pollId: string; messageId: number } | null> {
  const j = await botRaw('sendPoll', {
    chat_id: chatId,
    question: question.slice(0, 300),
    options: options.map((o) => o.slice(0, 100)),
    is_anonymous: false,
    allows_multiple_answers: false,
  });
  const pollId = j?.ok ? j.result?.poll?.id : undefined;
  const messageId = j?.ok ? j.result?.message_id : undefined;
  if (!pollId || !messageId) return null;
  return { pollId, messageId };
}

/** Close voting. An already-closed poll is a success, not a failure. */
export async function stopPoll(chatId: string | number, messageId: number): Promise<boolean> {
  const j = await botRaw('stopPoll', { chat_id: chatId, message_id: messageId });
  if (j?.ok) return true;
  return /already been closed/i.test(j?.description ?? '');
}

export async function groupId(db: SupabaseClient): Promise<string | null> {
  const { data } = await db.from('config').select('value').eq('key', 'telegram_group_chat_id').single();
  return ((data?.value as { id?: string })?.id ?? null);
}

/** Zero-sum failure: loudest event. Red block to group + immediate Archit DM, any hour. */
export async function zeroSumAlert(db: SupabaseClient, detail: string): Promise<void> {
  const { sendGroup } = await import('@/lib/notify/quiet');
  const tg = telegram();
  const { data: archit } = await db.from('players').select('telegram_chat_id').eq('id', 'archit').single();
  const chatId = (archit as { telegram_chat_id?: string } | null)?.telegram_chat_id;
  if (tg && chatId) {
    try {
      const r = await tg.send(chatId, 'zero_sum_failure', { text: `Ledger locked. Balances do not sum to ₹0. ${detail}` });
      await log(db, 'archit', 'telegram', 'zero_sum_failure', { detail }, 'SENT', r.messageId);
    } catch (e) {
      await log(db, 'archit', 'telegram', 'zero_sum_failure', { detail }, 'FAILED', undefined, (e as Error).message);
    }
  }
  await sendGroup(db, `Ledger locked. Balances do not sum to ₹0. No further writes until it reconciles.`, { urgent: true });
  await db.from('config').upsert({ key: 'ledger_locked', value: { at: new Date().toISOString(), detail } }, { onConflict: 'key' });
}

/** Clear the lock after a successful write. */
export async function clearLedgerLock(db: SupabaseClient): Promise<boolean> {
  const { data } = await db.from('config').select('value').eq('key', 'ledger_locked').single();
  if (!data) return false;
  await db.from('config').delete().eq('key', 'ledger_locked');
  return true;
}
