// Мелкие помощники без знаний о предметной области.

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** Любой текст из базы и с hh попадает в разметку только через esc(). */
export const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ENTITIES[char]);

export const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

/** plural(5, 'чат', 'чата', 'чатов') -> «5 чатов» */
export function plural(n, one, few, many) {
  const tens = n % 100, units = n % 10;
  const word = tens > 10 && tens < 20 ? many : units === 1 ? one : units >= 2 && units <= 4 ? few : many;
  return `${n} ${word}`;
}
/** «на 5 вакансий» */
export const vacancies = n => plural(n, 'вакансию', 'вакансии', 'вакансий');

/** localStorage, который не падает, если браузер его запретил. */
export const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* настройка просто не запомнится */ } },
};

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

export const readFiles = async input => {
  const texts = await Promise.all([...input.files].map(file => file.text()));
  input.value = '';  // чтобы тот же файл можно было выбрать ещё раз
  return texts;
};

/**
 * Перерисовывает блок, только если разметка изменилась. Фокус и курсор возвращаются
 * на элемент с тем же data-key, прокрутка — блокам с тем же data-scroll, поэтому
 * обновление списка не мешает читать и печатать.
 */
export function paint(element, html) {
  if (element.paintedHtml === html) return false;
  const active = element.contains(document.activeElement) ? document.activeElement : null;
  const key = active?.dataset.key;
  const caret = active?.matches('textarea, input[type=text]') ? [active.selectionStart, active.selectionEnd] : null;

  const scrolled = $$('[data-scroll]', element).filter(box => box.scrollTop).map(box => [box.dataset.scroll, box.scrollTop]);

  element.innerHTML = html;
  element.paintedHtml = html;

  for (const [name, top] of scrolled) {
    const box = $(`[data-scroll="${CSS.escape(name)}"]`, element);
    if (box) box.scrollTop = top;
  }
  const next = key && $(`[data-key="${CSS.escape(key)}"]`, element);
  if (next) {
    next.focus({ preventScroll: true });
    if (caret) next.setSelectionRange(...caret);
  }
  return true;
}
