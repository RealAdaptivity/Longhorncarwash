// Who may call the alert functions, and sending to the Telegram group.
//
// This repo is public: never write a bot token or alert code here. The bot
// token is the TELEGRAM_BOT_TOKEN secret (Supabase -> Edge Functions ->
// Secrets). The alert code lives in the database (Supabase Vault), which sends
// it with every call: supabase/migrations/20261230_alert_secret.sql.

// The LHC group. Not a secret: it is useless without the bot token.
const LHC_CHAT = '-1005643621469';

/** Did the database send this call? */
export async function assertWebhookSecret(req) {
  const given = req.headers.get('x-webhook-secret');
  if (!given) return false;
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const res = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/rpc/check_alert_secret`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_secret: given }),
  });
  if (!res.ok) {
    console.error('Could not check the alert code:', res.status, await res.text());
    return false;
  }
  return (await res.json()) === true;
}

/** Post to the LHC group. Never throws; returns whether Telegram accepted it. */
export async function sendTelegram(text) {
  const token = Deno.env.get('TELEGRAM_BOT_TOKEN');
  if (!token) {
    console.error('TELEGRAM_BOT_TOKEN secret is not set; the message was not sent.');
    return false;
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: Deno.env.get('TELEGRAM_CHAT_ID') || LHC_CHAT, text }),
    });
    if (res.ok) return true;
    console.error('Telegram refused the message:', res.status, await res.text());
  } catch (err) {
    // The error text can contain the address, and the address contains the token.
    console.error('Could not reach Telegram:', err?.name ?? 'error');
  }
  return false;
}
