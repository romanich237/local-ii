// Проверенные идентификаторы из сохранённых наборов Telegram.
// https://t.me/addemoji/TgAndroidIcons
// https://t.me/addemoji/tgiosicons
export const emoji = Object.freeze({
  bot: { fallback: '🤖', id: '5931415565955503486' },
  key: { fallback: '🔑', id: '6005570495603282482' },
  docs: { fallback: '📖', id: '5897850551156084824' },
  chat: { fallback: '💬', id: '5886666250158870040' },
  stats: { fallback: '📊', id: '5877485980901971030' },
  server: { fallback: '🖥', id: '5942734685976138521' },
  settings: { fallback: '⚙️', id: '5904258298764334001' },
  add: { fallback: '➕', id: '5877219383691972108' },
  success: { fallback: '✅', id: '5776375003280838798' },
  error: { fallback: '❌', id: '5778527486270770928' },
});

export function button(text, callbackData, icon, style) {
  return { text, callback_data: callbackData, icon, ...(style ? { style } : {}) };
}

export function buildKeyboard(markup, premium) {
  if (!markup) return undefined;
  return {
    ...markup,
    inline_keyboard: markup.inline_keyboard.map(row => row.map(({ icon, ...item }) => {
      const symbol = emoji[icon];
      if (!symbol) return item;
      if (premium) return { ...item, icon_custom_emoji_id: symbol.id };
      return { ...item, text: symbol.fallback + ' ' + item.text };
    })),
  };
}

export function buildMessage(chat, text, markup, icon, premium) {
  const symbol = emoji[icon];
  const payload = {
    chat_id: chat,
    text: symbol ? symbol.fallback + ' ' + text : text,
    protect_content: true,
  };
  if (symbol && premium) {
    // Telegram offsets and lengths are measured in UTF-16 code units.
    payload.entities = [{
      type: 'custom_emoji',
      offset: 0,
      length: symbol.fallback.length,
      custom_emoji_id: symbol.id,
    }];
  }
  if (markup) payload.reply_markup = buildKeyboard(markup, premium);
  return payload;
}

function containsCustomIcons(markup) {
  return Boolean(markup?.inline_keyboard?.some(row => row.some(item => item.icon_custom_emoji_id)));
}

// Never retry an ambiguous network error: the first message might have been sent.
export function createTelegramSender(call) {
  let disabledUntil = 0;
  const disableTemporarily = () => { disabledUntil = Date.now() + 10 * 60 * 1000; };

  async function sendChunk(chat, text, markup, icon) {
    const premium = Date.now() >= disabledUntil;
    const payload = buildMessage(chat, text, markup, icon, premium);
    const customButtons = containsCustomIcons(payload.reply_markup);
    const customText = Boolean(payload.entities?.length);
    if (!customText && !customButtons) return call('sendMessage', payload);

    let result;
    try {
      result = await call('sendMessage', payload);
    } catch (error) {
      // Telegram explicitly rejected the request, so fallback cannot duplicate it.
      if (error.telegramCode !== 400) throw error;
      disableTemporarily();
      return call('sendMessage', buildMessage(chat, text, markup, icon, false));
    }

    // Some clients/API configurations may strip unsupported custom emoji.
    const strippedText = customText && !result?.entities?.some(entity => entity.type === 'custom_emoji');
    const strippedButtons = customButtons && !containsCustomIcons(result?.reply_markup);
    if (strippedText || strippedButtons) disableTemporarily();
    if (strippedButtons && result?.message_id) {
      // Preserve button labels and callback data without sending a second message.
      await call('editMessageReplyMarkup', {
        chat_id: chat,
        message_id: result.message_id,
        reply_markup: buildKeyboard(markup, false),
      }).catch(() => {});
    }
    return result;
  }

  return async function send(chat, text, markup, icon) {
    const chars = Array.from(String(text));
    let first = true;
    while (chars.length > 3800) {
      await sendChunk(chat, chars.splice(0, 3800).join(''), undefined, first ? icon : undefined);
      first = false;
    }
    return sendChunk(chat, chars.join(''), markup, first ? icon : undefined);
  };
}
