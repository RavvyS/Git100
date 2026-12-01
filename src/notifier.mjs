import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Dispatches streak reminders and status notifications across configured channels:
 * - ntfy.sh (free iOS/Android/Desktop push)
 * - Telegram Bot API
 * - Generic JSON webhook (Discord / Slack / custom)
 * - Native macOS Notification Center (when running locally on darwin)
 */
export function createNotifier(reminderConfig = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const execFileImpl = deps.execFileImpl || execFileAsync;
  const platform = deps.platform || process.platform;

  async function send({ title, message, priority = 'default', tags = [], clickUrl = '' }) {
    const results = [];

    // 1. ntfy.sh
    if (reminderConfig.ntfyTopic) {
      try {
        const base = (reminderConfig.ntfyUrl || 'https://ntfy.sh').replace(/\/+$/, '');
        const url = `${base}/${encodeURIComponent(reminderConfig.ntfyTopic)}`;
        const headers = {
          Title: title,
          Priority: priority,
          ...(tags.length ? { Tags: tags.join(',') } : {}),
          ...(clickUrl ? { Click: clickUrl } : {}),
        };
        const res = await fetchImpl(url, { method: 'POST', headers, body: message });
        results.push({ channel: 'ntfy', ok: res.ok, status: res.status });
      } catch (err) {
        results.push({ channel: 'ntfy', ok: false, error: err.message });
      }
    }

    // 2. Telegram Bot API (safely truncated to Telegram's 4096-char limit)
    if (reminderConfig.telegramBotToken && reminderConfig.telegramChatId) {
      try {
        const url = `https://api.telegram.org/bot${reminderConfig.telegramBotToken}/sendMessage`;
        const fullText = clickUrl ? `${title}\n\n${message}\n\n${clickUrl}` : `${title}\n\n${message}`;
        const text = fullText.length > 3900 ? `${fullText.slice(0, 3880)}...\n(truncated)` : fullText;
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: reminderConfig.telegramChatId,
            text,
            disable_web_page_preview: true,
          }),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          console.error(`[git100-notify] Telegram API ${res.status}: ${body.slice(0, 300)}`);
        }
        results.push({ channel: 'telegram', ok: res.ok, status: res.status });
      } catch (err) {
        console.error(`[git100-notify] Telegram send error: ${err.message}`);
        results.push({ channel: 'telegram', ok: false, error: err.message });
      }
    }

    // 3. Generic JSON Webhook (Discord/Slack compatible payload)
    if (reminderConfig.webhookUrl) {
      try {
        const content = clickUrl ? `**${title}**\n${message}\n${clickUrl}` : `**${title}**\n${message}`;
        const res = await fetchImpl(reminderConfig.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            message,
            content,
            text: content,
            priority,
            url: clickUrl || undefined,
          }),
        });
        results.push({ channel: 'webhook', ok: res.ok, status: res.status });
      } catch (err) {
        results.push({ channel: 'webhook', ok: false, error: err.message });
      }
    }

    // 4. Native macOS Notification Center (only on local macOS runs, never on Linux CI)
    if (reminderConfig.macosDesktop && platform === 'darwin' && !process.env.CI) {
      try {
        const script = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';
        await execFileImpl('osascript', ['-e', script, title, message]);
        results.push({ channel: 'macos', ok: true });
      } catch (err) {
        results.push({ channel: 'macos', ok: false, error: err.message });
      }
    }

    return results;
  }

  return { send };
}
