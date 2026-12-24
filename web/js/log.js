// Журнал справа: новое снизу, как в консоли.
import { $, $$, esc, store } from './util.js';

const TAGS = { step: 'ШАГ', info: 'ИНФО', success: 'ОК', warn: 'ВНИМ', error: 'ОШИБ' };
const MAX_ENTRIES = 1000;
let lastId = 0;

export const lastLogId = () => lastId;

const entryHtml = ({ level, ts, msg }) => {
  const at = new Date(ts * 1000);
  return `<div class="entry ${esc(level)}"><time title="${at.toLocaleDateString('ru-RU')}">${at.toLocaleTimeString('ru-RU')}</time><span>${TAGS[level] || 'ИНФО'}</span><div>${esc(msg.trim())}</div></div>`;
};

const toBottom = () => { $('#logLines').scrollTop = $('#logLines').scrollHeight; };

export function appendLog(entries) {
  // Опросы могут наложиться друг на друга: уже показанное пропускаем
  const fresh = entries.filter(entry => entry.id > lastId);
  if (!fresh.length) return;
  lastId = fresh.at(-1).id;

  const box = $('#logLines');
  const following = box.scrollHeight - box.scrollTop - box.clientHeight < 40;  // читают старое — не дёргаем
  box.insertAdjacentHTML('beforeend', fresh.map(entryHtml).join(''));
  while (box.childElementCount > MAX_ENTRIES) box.firstElementChild.remove();
  if (following) toBottom();

  for (const button of $$('.log-levels button')) {
    const { level } = button.dataset;
    $('span', button).textContent = level === 'all' ? box.childElementCount : $$(`.entry.${level}`, box).length;
  }
}

function toggle(open) {
  $('#log').hidden = !open;
  $('#logBtn').setAttribute('aria-pressed', open);
  store.set('log', open ? '1' : '0');
  if (open) toBottom();
}

function showLevel(level) {
  $('#log').dataset.level = level;
  $$('.log-levels button').forEach(button => button.setAttribute('aria-pressed', button.dataset.level === level));
  toBottom();
}

export function initLog() {
  $('#logBtn').onclick = () => toggle($('#log').hidden);
  $('#logClose').onclick = () => toggle(false);
  $$('.log-levels button').forEach(button => { button.onclick = () => showLevel(button.dataset.level); });
  showLevel('all');
  toggle(store.get('log') === '1');
}
