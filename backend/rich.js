import { buildKeyboard, emoji } from './emoji.js';

export const escapeHtml = value => String(value).replace(/[&<>"]/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
})[char]);

export function heading(title, icon, premium = true) {
  const symbol = emoji[icon];
  const prefix = symbol ? (premium
    ? '<tg-emoji emoji-id="' + symbol.id + '">' + symbol.fallback + '</tg-emoji> '
    : symbol.fallback + ' ') : '';
  return '<h1>' + prefix + escapeHtml(title) + '</h1>';
}

export function paragraphs(value) {
  // Пользовательский и сгенерированный текст никогда не интерпретируется как HTML.
  return String(value).split(/\n\s*\n/).map(block =>
    '<p>' + escapeHtml(block).replace(/\r?\n/g, '<br>') + '</p>').join('');
}

export function table(rows) {
  return '<table><tr><th>Параметр</th><th>Значение</th></tr>' +
    rows.map(([key, value]) => '<tr><td>' + escapeHtml(key) + '</td><td>' + escapeHtml(value) + '</td></tr>').join('') +
    '</table>';
}

// Нативный сворачиваемый блок Rich Message. Без open он скрыт по умолчанию.
export function details(title, body) {
  return '<details><summary>' + escapeHtml(title) + '</summary>' + body + '</details>';
}

export const rejected = error => [400, 404].includes(error.telegramCode);

export function createPanelSender(call, send) {
  let richDisabledUntil = 0;
  let premiumDisabledUntil = 0;
  return async function panel(chat, { title, body = '', text, markup, icon, editId, editOnly = false }) {
    const plain = title + (text ? '\n\n' + text : '');
    if (Date.now() >= richDisabledUntil) {
      const modes = Date.now() >= premiumDisabledUntil ? [true, false] : [false];
      for (const premium of modes) {
        const payload = {
          chat_id: chat, rich_message: { html: heading(title, icon, premium) + body },
          ...(markup ? { reply_markup: buildKeyboard(markup, premium) } : {}),
          ...(editId ? { message_id: editId } : {}),
        };
        try {
          const message = await call(editId ? 'editMessageText' : 'sendRichMessage', payload);
          return message;
        } catch (error) {
          if (editId && error.telegramNotModified) return { message_id: editId };
          if (!rejected(error)) throw error;
          if (premium) premiumDisabledUntil = Date.now() + 10 * 60 * 1000;
        }
      }
      // Старый Bot API может не поддерживать rich_message; не отключаем обычные сообщения.
      if (!editId) richDisabledUntil = Date.now() + 10 * 60 * 1000;
    }
    if (editId && plain.length <= 3800) {
      try {
        return await call('editMessageText', {
          chat_id: chat, message_id: editId, text: plain,
          ...(markup ? { reply_markup: buildKeyboard(markup, false) } : {}),
        });
      } catch (error) {
        if (error.telegramNotModified) return { message_id: editId };
        if (!rejected(error)) throw error;
      }
    }
    if (editOnly) return null;
    return send(chat, plain, markup, icon);
  };
}
