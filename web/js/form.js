// Анкета и письмо вакансии. Несохранённое живёт в drafts, поэтому перерисовка списка его не теряет.
import { api } from './api.js';
import { startJob } from './jobs.js';
import { changed, loadDetails, loadRows, rowOf, state } from './state.js';
import { ask, toast } from './ui.js';
import { $, $$, esc } from './util.js';

const drafts = new Map();  // id -> { answers: { вопрос: ответ }, letter }
const saved = new Set();   // вакансии, у которых рядом с кнопкой надо написать «Сохранено»

const isChoice = question => question.type === 'radio' || question.type === 'checkbox';
const isEmpty = answer => (Array.isArray(answer) ? !answer.length
  : answer && typeof answer === 'object' ? !String(answer.text || '').trim()
  : !String(answer ?? '').trim());

/** Сохранённое на сервере плюс то, что набрано сейчас. */
function formOf(full) {
  const draft = drafts.get(full.id);
  const questions = (full.questions || []).map(question => (draft && question.question in draft.answers
    ? { ...question, answer: draft.answers[question.question], answer_source: 'ты' } : question));
  return { questions, letter: draft?.letter ?? full.letter ?? '' };
}

const needsLetter = (row, full) => !!(row.letter_hint || full.letter?.trim());

/** Почему откликнуться нельзя; пустая строка — можно. */
function obstacle(row, { questions, letter }) {
  if (row.struck) return 'Вакансия вычеркнута';
  const missing = questions.filter(question => question.type !== 'unknown' && isEmpty(question.answer)).length;
  if (missing) return `Нет ответа на ${missing} вопр.`;
  return row.letter_hint && !letter.trim() ? 'Напиши письмо под требование или вставь письмо по умолчанию' : '';
}

const sourceOf = question => (question.type === 'unknown' ? '' : isEmpty(question.answer) ? 'нет ответа' : question.answer_source || '');

// ---------- разметка ----------
function choiceHtml(question, name) {
  const chosen = [question.answer].flat();
  const labels = chosen.map(item => item?.option ?? item);
  const options = question.options.map((option, i) => `<label class="pick"><input type="${question.type}" name="${name}" value="${esc(option)}"
    data-key="${name}-${i}" ${labels.includes(option) ? 'checked' : ''}>${esc(option)}</label>`).join('');
  const custom = question.customOptions?.length
    ? `<input type="text" data-custom data-key="${name}-custom" placeholder="Текст для «${esc(question.customOptions[0])}»" value="${esc(chosen.find(item => item?.option)?.text)}">` : '';
  return `<div class="picks">${options}</div>${custom}`;
}

function questionHtml(question, i, id) {
  const name = `q-${esc(id)}-${i}`, source = sourceOf(question);
  const field = question.type === 'unknown' ? '<p class="hint">Вопрос не распознан — ответишь на странице отклика.</p>'
    : isChoice(question) ? choiceHtml({ options: [], ...question }, name)
    : `<textarea rows="2" data-key="${name}" aria-label="${esc(question.question)}" placeholder="Твой ответ">${esc(typeof question.answer === 'string' ? question.answer : '')}</textarea>`;
  return `<fieldset class="question" data-question="${i}">
    <div class="text"><span>${i + 1}. ${esc(question.question)}</span><span class="source ${source === 'нет ответа' ? 'missing' : ''}">${esc(source)}</span></div>${field}</fieldset>`;
}

export function formHtml(row, full) {
  const form = formOf(full), reason = obstacle(row, form), withLetter = needsLetter(row, full);
  const editable = withLetter || form.questions.length;
  const hint = reason || (saved.has(row.id) ? 'Сохранено' : row.has_tests && !form.questions.length ? 'Анкета соберётся при отклике' : '');
  return (row.letter_hint ? `<div class="requirement"><b>Требование к сопроводительному письму</b>${esc(row.letter_hint)}</div>` : '')
    + (form.questions.length ? `<section class="block"><h4>Анкета: ${form.questions.length} вопр.</h4>${form.questions.map((question, i) => questionHtml(question, i, row.id)).join('')}</section>` : '')
    + (withLetter ? `<section class="block"><header><h4>Письмо для этой вакансии</h4><button type="button" class="btn" data-default-letter>Вставить письмо по умолчанию</button></header>
      <textarea class="letter" rows="7" data-key="letter-${esc(row.id)}" aria-label="Письмо для этой вакансии" placeholder="Выполни требование работодателя из блока выше">${esc(form.letter)}</textarea></section>` : '')
    + `<div class="row"><button type="button" class="btn primary" data-apply data-job="apply-${esc(row.id)}" data-busy="Отклик…" ${reason ? 'disabled' : ''}><span>Откликнуться</span></button>
      ${editable ? '<button type="button" class="btn" data-save>Сохранить</button>' : ''}<span class="hint" data-hint role="status">${esc(hint)}</span></div>`;
}

// ---------- ввод ----------
function readChoice(box, question) {
  const text = $('[data-custom]', box)?.value.trim() || '';
  const picked = $$('input:checked', box).map(({ value }) => (question.customOptions?.includes(value) ? { option: value, text } : value));
  return question.type === 'radio' ? picked[0] ?? '' : picked;
}

function remember(id, field) {
  const full = state.details.get(id);
  if (!full) return;
  const draft = drafts.get(id) || { answers: {} };
  const box = field.closest('[data-question]');
  if (field.matches('.letter')) draft.letter = field.value;
  else if (box) {
    const question = full.questions[box.dataset.question];
    draft.answers[question.question] = isChoice(question) ? readChoice(box, question) : field.value.trim();
  } else return;
  drafts.set(id, draft);
  saved.delete(id);
}

/** Пока печатают, форму не пересобираем: обновляются только подписи и кнопка. */
function refresh(container, id) {
  const form = formOf(state.details.get(id)), reason = obstacle(rowOf(id), form);
  for (const box of $$('[data-question]', container)) {
    const source = sourceOf(form.questions[box.dataset.question]);
    $('.source', box).textContent = source;
    $('.source', box).classList.toggle('missing', source === 'нет ответа');
  }
  $('[data-apply]', container).disabled = !!reason;
  $('[data-hint]', container).textContent = reason;
}

// ---------- сохранение и отклик ----------
async function save(id) {
  const row = rowOf(id), full = state.details.get(id), form = formOf(full);
  const result = await api(`/api/vacancy/${id}`, { questions: form.questions, ...(needsLetter(row, full) ? { letter: form.letter } : {}) });
  // Письмо по умолчанию сервер отдельно не хранит: оставляем его в поле, чтобы было видно, что уйдёт
  const isDefault = form.letter.trim() && form.letter.trim() === state.defaultLetter.trim();
  if (isDefault) drafts.set(id, { answers: {}, letter: form.letter }); else drafts.delete(id);
  await Promise.all([loadDetails(id), loadRows()]);
  return result;
}

/** Перед массовым откликом: набранное, но не сохранённое тоже должно уйти. */
export async function saveDrafts(ids) {
  for (const id of ids) {
    const draft = drafts.get(id);
    if (draft && (Object.keys(draft.answers).length || draft.letter?.trim() !== state.defaultLetter.trim())) await save(id);
  }
}

const LETTER_WARNING = {
  default: 'Требование к письму не выполнено: уйдёт письмо по умолчанию. Работодатель может отсеять такой отклик.',
  incomplete: 'Твоё письмо не выполняет требование работодателя. Уйдёт как есть.',
};

async function apply(id) {
  const row = rowOf(id), full = state.details.get(id);
  const editable = needsLetter(row, full) || full.questions?.length;
  const { letter_state: letterState } = editable ? await save(id) : row;
  const how = state.mode === 'auto' ? 'Система отправит отклик сама.' : 'Система всё заполнит, «Откликнуться» в браузере нажмёшь сам.';
  const agreed = await ask({
    title: `Откликнуться на «${row.title}»?`,
    text: [how, LETTER_WARNING[letterState]].filter(Boolean).join('\n\n'),
    yes: 'Откликнуться',
  });
  if (!agreed) return;
  if (state.server.task) toast('Сейчас идёт другая работа, отклик встал в очередь');
  await startJob('apply', { ids: [id], mode: state.mode, any_letter: true }, `apply-${id}`);
}

export function initForms() {
  const idOf = element => element.closest('[data-id]')?.dataset.id;

  document.addEventListener('input', event => {
    const container = event.target.closest('.details');
    if (!container) return;
    remember(idOf(container), event.target);
    refresh(container, idOf(container));
  });

  document.addEventListener('click', async event => {
    const button = event.target.closest('.details button');
    if (!button) return;
    const id = idOf(button);
    if ('defaultLetter' in button.dataset) {
      drafts.set(id, { answers: {}, ...drafts.get(id), letter: state.defaultLetter });
      changed();
    }
    if ('save' in button.dataset) {
      saved.add(id);
      await save(id);
    }
    if ('apply' in button.dataset) await apply(id);
  });
}
