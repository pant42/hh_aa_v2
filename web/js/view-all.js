// Вкладка «Все вакансии»: сбор, фильтры, список и открытая вакансия.
import { api } from './api.js';
import { applyToList } from './apply.js';
import { startJob } from './jobs.js';
import { changed, hasQuiz, loadAll, rowOf, state } from './state.js';
import { ask, notice } from './ui.js';
import { $, $$, esc, paint, store } from './util.js';
import { cardHtml, detailsHtml, MARKS, markOf, strikeHtml } from './vacancy.js';

/** id выпадающего списка -> значение -> условие */
const FILTERS = {
  kind: { plain: row => !hasQuiz(row) && !row.letter_hint, quiz: hasQuiz, mail: row => !!row.letter_hint },
  salary: { yes: row => !!row.salary_text, no: row => !row.salary_text },
  place: {
    remote: row => /удал/i.test(row.work_format || ''),
    hybrid: row => /гибрид/i.test(row.work_format || ''),
    office: row => /на месте/i.test(row.work_format || ''),
    none: row => !row.work_format,
  },
};
const marksOn = new Set();  // пусто — видны все

const query = () => $('#q').value.trim().toLowerCase();

function visibleRows() {
  const text = query();
  const tests = Object.entries(FILTERS).map(([id, options]) => options[$(`#${id}`).value]).filter(Boolean);
  if (marksOn.size) tests.push(row => marksOn.has(markOf(row)));
  if (text) tests.push(row => [row.title, row.company, ...(row.skills || [])].join(' ').toLowerCase().includes(text));
  return state.rows.filter(row => tests.every(test => test(row)));
}

function renderFilters() {
  const selects = Object.keys(FILTERS).map(id => $(`#${id}`));
  selects.forEach(select => select.classList.toggle('on', !!select.value));
  $('#resetFilters').hidden = !(query() || marksOn.size || selects.some(select => select.value));
  paint($('#marks'), Object.entries(MARKS).map(([mark, [name, tip]]) => `<button type="button" class="mark-${mark}" data-mark="${mark}" data-key="${mark}"
    data-tip="${esc(tip)}" aria-pressed="${marksOn.has(mark)}">${name}<span class="count">${state.rows.filter(row => markOf(row) === mark).length}</span></button>`).join(''));
}

function emptyText() {
  return state.rows.length ? 'Ничего не найдено. Измени фильтры'
    : 'Вакансий пока нет. Войди в hh через «Браузер и вход», вставь ссылку поиска и нажми «Собрать»';
}

export function renderAll() {
  renderFilters();
  const rows = visibleRows();
  const current = rowOf(state.selected) || rows[0];

  paint($('#list'), rows.map(row => `<div class="vacancy ${row.struck ? 'struck' : ''}" data-id="${esc(row.id)}">
    ${cardHtml(row, { selected: row === current })}${strikeHtml(row)}</div>`).join('') || `<div class="empty">${emptyText()}</div>`);
  $('#listFoot').textContent = state.rows.length ? `· показано ${rows.length} из ${state.rows.length}` : '';

  const pane = $('#details');
  const switched = pane.dataset.id !== (current?.id ?? '');
  pane.dataset.id = current?.id ?? '';
  pane.classList.toggle('struck', !!current?.struck);
  paint(pane, current ? detailsHtml(current) : '<div class="empty">Здесь откроется вакансия</div>');
  if (switched) pane.scrollTop = 0;
}

/** Другой набор вакансий смотрят с начала. */
function refilter() {
  changed();
  $('#view-all').scrollTop = 0;
}

/** Открыть список, отфильтрованный по навыку (из «Анализа требований»). */
export function searchFor(text) {
  $('#q').value = text;
  state.tab = 'all';
  refilter();
}

function collect() {
  const url = $('#searchUrl').value.trim();
  if (!/^https:\/\/([\w-]+\.)*hh\.ru\/search\/vacancy/.test(url)) {
    return notice('Нужна ссылка поиска', 'Настрой поиск на hh.ru и скопируй адрес вида https://hh.ru/search/vacancy?…');
  }
  const pages = Math.min(100, Math.max(1, +$('#pages').value || 1));
  store.set('searchUrl', url);
  store.set('pages', pages);
  return startJob('collect', { url, pages });
}

async function clearList() {
  const agreed = await ask({
    title: 'Очистить весь список?',
    text: 'Удалятся вакансии, подборка и чаты. Отправленные отклики система запомнит, чтобы не откликнуться повторно.',
    yes: 'Да', yesStyle: 'quiet', no: 'Нет', noStyle: 'danger',
  });
  if (!agreed) return;
  await api('/api/clear', {});
  state.details.clear();
  state.expanded.clear();
  await loadAll();
}

export function initAll() {
  $('#searchUrl').value = store.get('searchUrl') || '';
  $('#pages').value = store.get('pages') || 10;
  $('#collectForm').onsubmit = event => { event.preventDefault(); collect(); };
  $$('[data-pages]').forEach(button => {
    button.onclick = () => { $('#pages').value = Math.min(100, Math.max(1, +$('#pages').value + +button.dataset.pages)); };
  });
  $('#applyList').onclick = () => applyToList(visibleRows());
  $('#clearBtn').onclick = clearList;

  $('#q').oninput = refilter;
  for (const id of Object.keys(FILTERS)) {
    const select = $(`#${id}`);
    select.value = store.get(`f-${id}`) || '';
    select.onchange = () => { store.set(`f-${id}`, select.value); refilter(); };
  }
  $('#marks').onclick = event => {
    const mark = event.target.closest('[data-mark]')?.dataset.mark;
    if (!mark) return;
    if (!marksOn.delete(mark)) marksOn.add(mark);
    refilter();
  };
  $('#resetFilters').onclick = () => {
    $('#q').value = '';
    marksOn.clear();
    for (const id of Object.keys(FILTERS)) { $(`#${id}`).value = ''; store.set(`f-${id}`, ''); }
    refilter();
  };
}
