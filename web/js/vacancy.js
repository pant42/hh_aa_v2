// Как выглядит вакансия: карточка в списке и подробности. Одни и те же во «Всех вакансиях» и в «Топе».
import { formHtml } from './form.js';
import { detailsOf, hasQuiz, isApplied, quizUnread } from './state.js';
import { esc, icon, plural } from './util.js';

/** Метка давности (core/freshness.py) -> название и пояснение. Цвета — .mark-* в style.css. */
export const MARKS = {
  new: ['Новая', 'Создана не больше 7 дней назад. Похоже, действительно ищут сейчас'],
  raised: ['Поднятая', 'Создана от недели до 2 месяцев назад, дату публикации обновили. На hh выглядит новее, чем есть'],
  recreated: ['Пересозданная', 'У этой компании уже была вакансия почти с тем же текстом под другим номером'],
  long: ['Давно', 'Создана больше 60 дней назад. Может висеть для вида или для сбора резюме, но бывает, что ищут редкого специалиста'],
  none: ['Без метки', 'Дата создания неизвестна (появится, когда вакансия снова встретится при сборе) или вакансию давно не поднимали'],
};
export const markOf = row => row.mark || 'none';

// ---------- кусочки карточки ----------
/** «от 230 000 до 260 000 ₽ на руки» -> «230–260 тыс ₽» */
function shortSalary(text) {
  if (!text) return '';
  const thousands = pattern => Math.round((text.match(pattern)?.[1] || '').replace(/\D/g, '') / 1000);
  const from = thousands(/от\s*(\d[\d\s\u00a0]*)/), to = thousands(/до\s*(\d[\d\s\u00a0]*)/);
  if (!from && !to) return text;
  const range = from && to ? (from === to ? from : `${from}–${to}`) : from ? `от ${from}` : `до ${to}`;
  return `${range} тыс ${text.match(/[₽$€₸]/)?.[0] || '₽'}`;
}

function shortDate(seconds) {
  const date = new Date(seconds * 1000), thisYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', ...(thisYear ? {} : { year: '2-digit' }) });
}

function ageHtml(row) {
  const mark = markOf(row);
  const facts = [
    row.created_at && `создана ${shortDate(row.created_at)}`,
    row.published_at && `поднята ${shortDate(row.published_at)}`,
    row.twins && `${plural(row.twins, 'похожая была', 'похожие были', 'похожих было')} раньше`,
    row.responses && plural(row.responses, 'отклик', 'отклика', 'откликов'),
  ].filter(Boolean).join(', ');
  return `<span data-tip="${esc(MARKS[mark][1])}">${mark === 'none' ? '' : `<b>${MARKS[mark][0]}</b> `}${esc(facts)}</span>`;
}

const cut = (text, max) => (text.length > max ? `${text.slice(0, max).replace(/\s\S*$/, '')}…` : text);
const needHtml = (kind, tip) => `<span class="need ${kind}" role="img" aria-label="${esc(tip)}" data-tip="${esc(tip)}">${icon(kind === 'mail' ? 'mail' : 'pencil')}</span>`;

/** Что нужно для отклика: красный конверт — письмо под требование, синий карандаш — ответы на анкету. */
function needsHtml(row) {
  if (isApplied(row)) return '<span class="good">Отклик отправлен</span>';
  const needs = [];
  if (row.letter_hint) {
    const head = row.letter_state === 'ready' ? 'Письмо под требование готово' : 'Нужно письмо';
    needs.push(needHtml('mail', `${head}. В описании есть фраза:\n«${cut(row.letter_hint, 280)}»`));
  }
  if (row.q_missing) needs.push(needHtml('quiz', `Нужны ответы на анкету: ${row.q_missing} из ${row.q_count}`));
  else if (quizUnread(row)) needs.push(needHtml('quiz', 'Есть анкета, вопросы соберутся при отклике'));
  if (row.status === 'failed') needs.unshift(`<span class="bad" data-tip="${esc(row.apply_note || '')}">Ошибка отклика</span>`);
  if (!needs.length) needs.push(`<span>${hasQuiz(row) ? 'Анкета заполнена' : 'Можно откликнуться'}</span>`);
  return needs.join('');
}

// ---------- карточка ----------
/** expanded: true/false — карточка раскрывается на месте (топ); undefined — открывается справа (все вакансии). */
export function cardHtml(row, { selected = false, expanded } = {}) {
  const where = [row.company, row.work_format, row.area].filter(Boolean).join(' · ');
  const opens = expanded === undefined ? `aria-pressed="${selected}"` : `aria-expanded="${expanded}"`;
  return `<button type="button" class="card mark-${markOf(row)}" data-open ${opens} data-key="card-${esc(row.id)}">
    <span class="head"><span class="title">${esc(row.title)}</span><span class="pay">${esc(shortSalary(row.salary_text))}</span></span>
    <span class="sub"><span>${esc(where)}</span><span class="needs">${needsHtml(row)}</span></span>
    <span class="age">${ageHtml(row)}${expanded === undefined ? '' : `<span class="chevron">${icon('chevron')}</span>`}</span>
  </button>`;
}

export function strikeHtml(row) {
  const [name, tip, picture] = row.struck
    ? ['Вернуть', 'Вернуть. Вакансия снова попадёт в «Откликнуться»', 'undo']
    : ['Вычеркнуть', 'Вычеркнуть. Отклик на неё не уйдёт. Вакансия останется в списке бледной, её можно вернуть', 'cross'];
  return `<button type="button" class="icon-btn strike ${row.struck ? 'undo' : ''}" data-strike aria-label="${name}" data-tip="${tip}" data-key="strike-${esc(row.id)}">${icon(picture)}</button>`;
}

// ---------- подробности ----------
const block = (title, html) => `<section class="block"><h4>${title}</h4>${html}</section>`;

const answerText = answer => [answer].flat()
  .map(item => (item && typeof item === 'object' ? [item.option, item.text].filter(Boolean).join(': ') : item))
  .filter(Boolean).join(', ');

/** Что ушло с откликом: только для чтения. */
function sentHtml(full) {
  const questions = full.questions || [];
  const quiz = questions.length
    ? block(`Анкета при отклике: ${questions.length} вопр.`, questions.map((question, i) =>
        `<div>${i + 1}. ${esc(question.question)}<div class="prose">${esc(answerText(question.answer) || 'без ответа')}</div></div>`).join(''))
    : `<p class="hint">${full.has_tests ? 'Анкета была на странице отклика, вопросы не сохранились.' : 'Анкеты не было.'}</p>`;
  return quiz + (full.letter?.trim() ? block('Письмо для этой вакансии', `<div class="prose">${esc(full.letter)}</div>`) : '');
}

function aboutHtml(row, full) {
  const notes = [row.llm_summary, row.status !== 'needs_answers' && row.apply_note].filter(Boolean).join('\n');
  return (full.skills?.length ? block('Ключевые навыки', `<div class="chips">${full.skills.map(skill => `<span class="chip">${esc(skill)}</span>`).join('')}</div>`) : '')
    + (full.requirements?.length ? block('Требования', `<ul>${full.requirements.slice(0, 15).map(item => `<li>${esc(item)}</li>`).join('')}</ul>`) : '')
    + (notes ? block('Заметка', `<div class="prose">${esc(notes)}</div>`) : '')
    + `<div><a class="btn red-text" href="${esc(row.url)}" target="_blank" rel="noopener">Открыть на hh</a></div>`;
}

/** wide — для раскрытой строки «Топа»: две колонки, описание свёрнуто, пока не задан unfolded. */
export function detailsHtml(row, { wide = false, unfolded = false } = {}) {
  const full = detailsOf(row.id);
  if (!full) return '<p class="hint">Загружаю…</p>';
  const main = isApplied(row) ? sentHtml(full) : formHtml(row, full);
  const about = aboutHtml(row, full);
  const text = `<div class="prose">${esc(full.description)}</div>`;
  if (wide) {
    const description = full.description ? `<details class="whole" data-fold="text-${esc(row.id)}" ${unfolded ? 'open' : ''}>
      <summary data-key="text-${esc(row.id)}">${unfolded ? 'Скрыть' : 'Показать'} описание</summary>${text}</details>` : '';
    return `<div class="column">${main}</div><div class="column">${about}</div>${description}`;
  }
  const facts = [row.company, row.experience, row.work_format, row.area].filter(Boolean).join(' · ');
  return `<header><h3>${esc(row.title)}</h3><div class="hint">${esc(facts)}</div><div class="pay">${esc(row.salary_text || '')}</div></header>${main}${about}${full.description ? block('Описание', text) : ''}`;
}
