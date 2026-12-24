// Вкладка «Топ вакансий»: подборка нейронки, ответы на анкеты, отклик.
import { api } from './api.js';
import { applyToTop } from './apply.js';
import { chooseFiles, showExport } from './exchange.js';
import { setApplyMode } from './jobs.js';
import { changed, GROUPS, hasQuiz, isApplied, loadPicks, loadRows, pickedRows, picksOf, state } from './state.js';
import { notice } from './ui.js';
import { $, $$, esc, paint, store } from './util.js';
import { cardHtml, detailsHtml, strikeHtml } from './vacancy.js';

const activeRows = () => pickedRows().filter(row => !row.struck);
const unfolded = new Set();  // что раскрыто: summary — «Вывод нейронки», rest — «Не вошли в топ», text-<id> — описание

function rowHtml(row, pick) {
  const expanded = state.expanded.has(row.id);
  const reason = (sign, tone, text) => (text ? `<div><b class="${tone}">${sign}</b>${esc(text)}</div>` : '');
  return `<div class="pick-row ${row.struck ? 'struck' : ''}" data-id="${esc(row.id)}">
    ${cardHtml(row, { expanded })}
    <div class="reasons">${reason('+', 'good', pick?.why)}${reason('−', 'bad', pick?.risks)}</div>
    ${strikeHtml(row)}
    ${expanded ? `<article class="details" data-scroll="${esc(row.id)}" aria-label="${esc(row.title)}">${detailsHtml(row, { wide: true, unfolded: unfolded.has(`text-${row.id}`) })}</article>` : ''}
  </div>`;
}

function summaryHtml({ summary, by, generated_at: when }) {
  if (!summary) return '';
  return `<details class="frame summary" data-fold="summary" ${unfolded.has('summary') ? 'open' : ''}><summary>Вывод нейронки</summary>
    <p>${esc(summary)}</p><div class="hint">${esc([by, when].filter(Boolean).join(' · '))}</div></details>`;
}

function groupHtml([group, title, hint]) {
  const picks = picksOf(group), rows = new Map(state.rows.map(row => [row.id, row]));
  if (!picks.length) return '';
  const struck = picks.filter(pick => rows.get(pick.id).struck).length;
  return `<section class="panel"><h2 data-tip="${esc(hint)}">${title} · ${picks.length}${struck ? `, вычеркнуто ${struck}` : ''}</h2>
    <div class="frame cards">${picks.map(pick => rowHtml(rows.get(pick.id), pick)).join('')}</div></section>`;
}

/** Всё, что нейронка не взяла. Свёрнуто, чтобы не мешать подборке. */
function restHtml() {
  const picked = new Set(pickedRows());
  const rest = state.rows.filter(row => !picked.has(row) && !isApplied(row));
  if (!rest.length) return '';
  return `<details class="rest" data-fold="rest" ${unfolded.has('rest') ? 'open' : ''}><summary>Не вошли в топ · ${rest.length}</summary>
    ${unfolded.has('rest') ? `<div class="frame cards">${rest.map(row => rowHtml(row)).join('')}</div>` : ''}</details>`;
}

function picksHtml() {
  if (!state.rows.length) return '<div class="empty">Сначала собери вакансии</div>';
  if (state.picks?.error) return `<div class="empty">${esc(state.picks.error)}</div>`;
  if (!pickedRows().length) {
    return `<div class="empty">Подборки пока нет. Скачай файл для нейронки, отправь его в чат с промптом и загрузи ответ.
      Или попроси ИИ-агента сделать подборку по <code>AGENT.md</code></div>`;
  }
  return summaryHtml(state.picks) + GROUPS.map(groupHtml).join('') + restHtml();
}

/** Пройденный шаг — с галочкой, текущий — в синей рамке. */
function renderSteps() {
  const active = activeRows(), waiting = active.filter(row => !isApplied(row));
  const done = [active.length > 0, active.length > 0 && waiting.every(row => row.can_apply), active.length > 0 && !waiting.length];
  $$('[data-step]').forEach((step, i) => {
    step.classList.toggle('done', done[i]);
    step.classList.toggle('current', i === done.indexOf(false));
  });
  $$('#applyMode button').forEach(button => button.setAttribute('aria-pressed', button.dataset.mode === state.mode));
}

export function renderTop() {
  renderSteps();
  paint($('#picks'), picksHtml());
}

export const topCount = () => activeRows().length;

// ---------- обмен с нейронкой ----------
async function exportPicks() {
  if (!state.rows.some(row => !isApplied(row) && !row.struck)) return notice('Нечего отбирать', 'Сначала собери вакансии.');
  return showExport('Скачано для подборки', await api('/api/top/export', {}), 'Нажми «Загрузить» на шаге 1 и выбери все файлы ответа разом.');
}

async function exportQuestions() {
  if (!activeRows().length) return notice('Подборки пока нет', 'Сначала получи её на шаге 1.');
  const ids = activeRows().filter(row => !isApplied(row) && (hasQuiz(row) || row.letter_hint)).map(row => row.id);
  if (!ids.length) return notice('Ответы не нужны', 'В подборке нет вакансий с анкетой или требованием к письму. Можно сразу откликаться.');
  return showExport('Скачано для ответов', await api('/api/answers/export', { ids }), 'Нажми «Загрузить» на шаге 2 и выбери все файлы ответа разом.');
}

async function importPicks(texts) {
  const { saved, dropped_ids: dropped } = await api('/api/top/import', { texts });
  await loadPicks();
  notice('Подборка загружена', [
    `Идеально подходят: ${saved.top}, средне: ${saved.medium}, с натяжкой: ${saved.stretch}.`,
    dropped.length && `Отброшено неизвестных id: ${dropped.length}.`,
    'Прочитай подборку, вычеркни лишнее и переходи к шагу 2.',
  ].filter(Boolean).join('\n'));
}

async function importAnswers(texts) {
  const result = await api('/api/answers/import', { texts });
  await loadRows();
  notice('Ответы загружены', [
    `Вакансий: ${result.vacancies || 0}, ответов на вопросы: ${result.answers || 0}.`,
    `Готовы к отклику: ${result.ready || 0}, нужны ответы: ${result.needs_answers || 0}.`,
    result.unknown_ids && `Отброшено чужих id: ${result.unknown_ids}.`,
    result.needs_answers ? 'Недостающие ответы заполни в карточках вакансий.' : 'Дальше шаг 3.',
  ].filter(Boolean).join('\n'));
}

export function initTop() {
  $('#topExport').onclick = exportPicks;
  $('#answersExport').onclick = exportQuestions;
  chooseFiles('#topImport', importPicks);
  chooseFiles('#answersImport', importAnswers);
  $('#applyTop').onclick = () => applyToTop(pickedRows());
  $('#applyMode').onclick = event => {
    const mode = event.target.closest('[data-mode]')?.dataset.mode;
    if (!mode) return;
    state.mode = mode;
    store.set('applyMode', mode);
    setApplyMode(mode);  // действует и на уже идущие отклики
    changed();
  };
  $('#picks').addEventListener('toggle', event => {
    const { fold } = event.target.dataset;
    if (!fold || unfolded.has(fold) === event.target.open) return;
    if (event.target.open) unfolded.add(fold); else unfolded.delete(fold);
    changed();
  }, true);
}
