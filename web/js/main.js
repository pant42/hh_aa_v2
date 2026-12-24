// Дашборд HH AutoApply: чистый JS без сборки. Отсюда всё запускается.
//
//   util, ui, api      — помощники, окна и подсказки, запросы к серверу
//   state              — данные и их загрузка; после изменений вызывает render()
//   jobs, log          — фоновая работа сервера и журнал
//   vacancy, form      — как выглядит вакансия; анкета, письмо и отклик на одну вакансию
//   apply              — массовый отклик
//   view-all, view-top, view-chats — вкладки
//   exchange, letter, skills       — окна обмена с нейронкой, письма и анализа требований
import { api } from './api.js';
import { initExchange } from './exchange.js';
import { initForms } from './form.js';
import { initJobs, poll, refreshActivity } from './jobs.js';
import { initLetter } from './letter.js';
import { initLog } from './log.js';
import { initSkills } from './skills.js';
import { changed, loadAll, loadLetter, onChange, rowOf, state } from './state.js';
import { initUi } from './ui.js';
import { $, $$, store } from './util.js';
import { initAll, renderAll } from './view-all.js';
import { chatsCount, initChats, renderChats } from './view-chats.js';
import { initTop, renderTop, topCount } from './view-top.js';

const VIEWS = { all: renderAll, top: renderTop, chats: renderChats };

function render() {
  store.set('tab', state.tab);
  $$('.view').forEach(view => { view.hidden = view.id !== `view-${state.tab}`; });
  $$('[data-tab]').forEach(button => button.setAttribute('aria-pressed', button.dataset.tab === state.tab));
  $('#count-all').textContent = state.rows.filter(row => !row.struck).length || '';
  $('#count-top').textContent = topCount() || '';
  $('#count-chats').textContent = chatsCount() || '';
  VIEWS[state.tab]();
  refreshActivity();
}

/** Карточка устроена одинаково на всех вкладках: открыть и вычеркнуть. */
function initCards() {
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-open], [data-strike]');
    const row = button && rowOf(button.closest('[data-id]').dataset.id);
    if (!row) return;
    if ('open' in button.dataset) {
      if (state.tab === 'all') state.selected = row.id;
      else if (!state.expanded.delete(row.id)) state.expanded.add(row.id);
      changed();
      return;
    }
    row.struck = !row.struck;  // сразу на экране, сервер — следом
    changed();
    try {
      await api(`/api/vacancy/${row.id}`, { struck: row.struck });
    } catch {
      row.struck = !row.struck;
      changed();
    }
  });
}

function initTabs() {
  $$('[data-tab]').forEach(button => { button.onclick = () => { state.tab = button.dataset.tab; changed(); }; });
  if (store.get('tab') in VIEWS) state.tab = store.get('tab');
}

onChange(render);
for (const init of [initUi, initTabs, initLog, initJobs, initCards, initForms, initAll, initTop, initChats, initExchange, initLetter, initSkills]) init();
render();
await Promise.allSettled([poll(), loadLetter(), loadAll()]);
