// Вкладка «Чаты»: список слева, переписка и ответ справа.
import { api } from './api.js';
import { chooseFiles, showExport } from './exchange.js';
import { startJob } from './jobs.js';
import { changed, loadChats, state } from './state.js';
import { ask, notice, toast } from './ui.js';
import { $, copyText, esc, paint, plural } from './util.js';

const KINDS = { invite: 'Приглашение', question: 'Вопрос', unknown: 'Непонятно', reject: 'Отказ', auto: 'Автоответ', own: 'Твоё сообщение' };
const WAITING = ['invite', 'question', 'unknown'];  // работодатель ждёт ответа
const CLOSING = ['reject', 'auto'];                 // можно закрыть, не отвечая

const drafts = new Map();  // id -> { reply, option }, пока не сохранено
let selected = null;

const isWaiting = chat => WAITING.includes(chat.kind) && !chat.closed_at;
const isClosing = chat => CLOSING.includes(chat.kind) && !chat.closed_at;
const replyOf = chat => drafts.get(chat.id) || { reply: chat.reply || '', option: chat.reply_option || '' };
const hasReply = ({ reply, option }) => !!(reply.trim() || option.trim());
const chatUrl = chat => `${(state.rows[0]?.url || 'https://hh.ru/').split('/vacancy/')[0].replace(/\/$/, '')}/chat/${chat.id}`;
const dateTime = seconds => new Date(seconds * 1000).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

const groups = () => [
  ['Ждут ответа', state.chats.filter(chat => isWaiting(chat) && !chat.sent_at && (chat.unread || chat.read_at))],
  ['Ты ответил', state.chats.filter(chat => chat.sent_at)],
  ['Отказы и автоответы', state.chats.filter(isClosing)],
  ['Прочитано системой', state.chats.filter(chat => chat.closed_at).slice(0, 50)],
];

export const chatsCount = () => state.chats.filter(chat => chat.unread && WAITING.includes(chat.kind)).length;

// ---------- разметка ----------
function rowHtml(chat, current) {
  const [kind, label] = chat.sent_at ? ['sent', 'Ответ отправлен'] : [chat.kind, KINDS[chat.kind] || chat.kind];
  return `<button type="button" class="chat-row" data-chat="${esc(chat.id)}" data-key="chat-${esc(chat.id)}" aria-pressed="${chat === current}">
    <b>${esc(chat.company)}</b><span class="kind ${esc(kind)}">${esc(label)}</span><span class="last">${esc(chat.message)}</span></button>`;
}

function replyHtml(chat) {
  const { reply, option } = replyOf(chat), id = esc(chat.id);
  const options = (chat.options || []).map((text, i) => `<label class="pick"><input type="radio" name="option-${id}" value="${esc(text)}" data-key="option-${id}-${i}" ${text === option ? 'checked' : ''}>${esc(text)}</label>`).join('');
  const hint = drafts.has(chat.id) ? 'не сохранено' : chat.reply_by ? `черновик: ${chat.reply_by}`
    : chat.thread?.length ? '' : 'Переписка не прочитана, видно только последнее сообщение';
  return `${options ? `<div class="picks" role="group" aria-label="Варианты ответа">${options}</div>` : ''}
    <textarea rows="3" data-key="reply-${id}" aria-label="Ответ работодателю" placeholder="Ответ работодателю: впиши сам или загрузи ответы нейронки">${esc(reply)}</textarea>
    <div class="row"><button type="button" class="btn primary" data-do="send">Отправить</button><button type="button" class="btn" data-do="save">Сохранить</button>
      <button type="button" class="btn" data-do="copy">Скопировать</button><span class="hint" data-hint role="status">${esc(hint)}</span></div>`;
}

function chatHtml(chat) {
  const thread = chat.thread?.length ? chat.thread : [{ text: chat.message }];
  const messages = thread.map(({ me, text }) => `<div class="message ${me ? 'mine' : ''}">${esc(text)}</div>`);
  if (chat.sent_at) {
    if (thread.at(-1).text !== chat.sent_text) messages.push(`<div class="message mine">${esc(chat.sent_text)}</div>`);
    messages.push(`<p class="hint">Отправлено ${dateTime(chat.sent_at)}</p>`);
  }
  return `<header><div>${esc(chat.title)}${chat.reason ? `<div class="hint">${esc(chat.reason)}</div>` : ''}</div>
      <a class="btn" href="${esc(chatUrl(chat))}" target="_blank" rel="noopener">Открыть чат</a></header>
    <div class="messages">${messages.join('')}</div>
    ${isWaiting(chat) && !chat.sent_at ? replyHtml(chat) : ''}`;
}

export function renderChats() {
  const shown = groups().filter(([, chats]) => chats.length), all = shown.flatMap(([, chats]) => chats);
  const current = all.find(chat => chat.id === selected) || all[0];
  selected = current?.id ?? null;

  paint($('#chatList'), shown.map(([title, chats]) => `<h4>${title} · ${chats.length}</h4>${chats.map(chat => rowHtml(chat, current)).join('')}`).join('')
    || '<div class="empty">Чаты ещё не проверялись. «Проверить чаты» прочитает список и ничего не откроет</div>');
  $('#chatTitle').textContent = current?.company || 'Переписка';
  if (paint($('#chat'), current ? chatHtml(current) : '<div class="empty">Здесь откроется переписка</div>')) {
    const messages = $('#chat .messages');
    if (messages) messages.scrollTop = messages.scrollHeight;
  }
}

// ---------- действия ----------
async function saveReply(chat) {
  if (!drafts.has(chat.id)) return;
  const { reply, option } = drafts.get(chat.id);
  await api(`/api/chat/${chat.id}`, { reply: reply.trim(), option, by: 'ты' });
  drafts.delete(chat.id);
}

const ACTIONS = {
  async save(chat) {
    await saveReply(chat);
    await loadChats();
    toast('Ответ сохранён');
  },
  async copy(chat) {
    const { reply, option } = replyOf(chat);
    if (await copyText(reply)) toast(option ? `Скопировано. В чате выбери «${option}» и вставь текст` : 'Скопировано, вставь в чат');
  },
  async send(chat) {
    const { reply, option } = replyOf(chat);
    const text = [option && `Вариант: «${option}»`, reply.trim()].filter(Boolean).join('\n');
    if (!await ask({ title: `Отправить ответ в чат «${chat.company}»?`, text, yes: 'Отправить' })) return;
    await saveReply(chat);
    await startJob('chat_send', { ids: [chat.id] });
  },
};

async function sendAll() {
  for (const chat of state.chats) await saveReply(chat);
  await loadChats();
  const ready = state.chats.filter(chat => !chat.sent_at && hasReply(replyOf(chat)));
  if (!ready.length) return notice('Нет ответов для отправки', 'Впиши ответ в чате или загрузи ответы нейронки.');
  const facts = ready.map(chat => ['•', `${chat.company}: ${[chat.reply_option, chat.reply].filter(Boolean).join(' · ')}`]);
  const agreed = await ask({ title: `Отправить ${plural(ready.length, 'ответ', 'ответа', 'ответов')} в чаты hh?`, facts, yes: 'Отправить' });
  if (agreed) await startJob('chat_send', { ids: ready.map(chat => chat.id) });
}

async function readThreads() {
  const count = state.chats.filter(isWaiting).length;
  if (!count) return notice('Нет чатов, где ждут ответа', 'Сначала нажми «Проверить чаты».');
  const agreed = await ask({
    title: `Прочитать ${plural(count, 'чат', 'чата', 'чатов')}?`,
    text: 'Система откроет их и заберёт переписку и варианты ответа. На hh эти чаты станут прочитанными. Ничего не пишет и не отправляет.',
    yes: 'Прочитать',
  });
  if (agreed) await startJob('chat_read');
}

async function closeChats() {
  const count = state.chats.filter(isClosing).length;
  const agreed = await ask({
    title: 'Закрыть отказы и автоответы?',
    text: `Система перечитает список и откроет их${count ? ` (${count} по последней проверке)` : ''}, чтобы они стали прочитанными. Приглашения, вопросы и непонятное не трогает.`,
    yes: 'Закрыть',
  });
  if (agreed) await startJob('chats', { close: true }, 'chats-close');
}

async function importReplies(texts) {
  const { saved, unknown, bad_option: badOption } = await api('/api/chats/import', { texts });
  await loadChats();
  notice('Ответы загружены', [
    `Ответов: ${saved}.`,
    unknown && `Чужих id: ${unknown}.`,
    badOption && `Вариантов не из списка чата: ${badOption}, они сброшены.`,
    'Проверь ответы в чатах перед отправкой.',
  ].filter(Boolean).join('\n'));
}

export function initChats() {
  $('#chatsScan').onclick = () => startJob('chats');
  $('#chatsClose').onclick = closeChats;
  $('#chatsRead').onclick = readThreads;
  $('#chatsSend').onclick = sendAll;
  $('#chatsExport').onclick = async () => showExport('Скачано для ответов в чатах', await api('/api/chats/export', {}), 'Нажми «Загрузить ответы» и выбери файл ответа.');
  chooseFiles('#chatsImport', importReplies);

  const current = () => state.chats.find(chat => chat.id === selected);
  $('#chatList').onclick = event => {
    const row = event.target.closest('[data-chat]');
    if (row) { selected = row.dataset.chat; changed(); }
  };
  $('#chat').oninput = () => {
    drafts.set(selected, { reply: $('#chat textarea').value, option: $('#chat input:checked')?.value || '' });
    $('#chat [data-hint]').textContent = 'не сохранено';
  };
  $('#chat').onclick = event => {
    const action = event.target.closest('[data-do]')?.dataset.do;
    if (!action) return;
    if (action !== 'save' && !hasReply(replyOf(current()))) toast('Ответ пустой');
    else ACTIONS[action](current());
  };
}
