// Окна подтверждения, короткие сообщения и подсказки при наведении.
import { $, $$, esc } from './util.js';

let answer = null;  // чем закончить открытый вопрос

/**
 * Вопрос с двумя кнопками, возвращает true или false.
 * facts — строки [число, пояснение, тон]; no: null — просто сообщение с одной кнопкой.
 */
export function ask({ title, text = '', facts = [], yes = 'Да', no = 'Отмена', yesStyle = 'primary', noStyle = 'quiet' }) {
  answer?.(false);
  const dialog = $('#askDlg');
  $('#askTitle').textContent = title;
  $('#askBody').innerHTML = (text ? `<p>${esc(text)}</p>` : '')
    + facts.map(([count, note, tone = '']) => `<div class="fact"><b class="${tone}">${esc(count)}</b><span>${esc(note)}</span></div>`).join('');
  $('#askYes').textContent = yes;
  $('#askYes').className = `btn ${yesStyle}`;
  $('#askNo').textContent = no ?? '';
  $('#askNo').className = `btn ${noStyle}`;
  $('#askNo').hidden = no === null;
  if (!dialog.open) dialog.showModal();
  $(no === null ? '#askYes' : '#askNo').focus();
  return new Promise(resolve => {
    answer = result => {
      answer = null;
      dialog.close();
      resolve(result);
    };
  });
}

export const notice = (title, text = '') => ask({ title, text, yes: 'Понятно', no: null });

let toastTimer;
export function toast(text) {
  const box = $('#toast');
  box.textContent = text;
  box.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('on'), 2500);
}

function showTooltip(target) {
  const box = $('#tooltip');
  box.hidden = !target;
  if (!target) return;
  box.textContent = target.dataset.tip;
  const at = target.getBoundingClientRect(), size = box.getBoundingClientRect(), gap = 8;
  const below = at.bottom + gap + size.height < innerHeight;
  box.style.top = `${below ? at.bottom + gap : at.top - gap - size.height}px`;
  box.style.left = `${Math.max(gap, Math.min(at.left + at.width / 2 - size.width / 2, innerWidth - size.width - gap))}px`;
}

export function initUi() {
  $('#askYes').onclick = () => answer?.(true);
  $('#askNo').onclick = () => answer?.(false);
  $('#askDlg').addEventListener('cancel', event => { event.preventDefault(); answer?.(false); });
  $$('[data-close]').forEach(button => { button.onclick = () => button.closest('dialog').close(); });

  const tipOf = event => event.target.closest?.('[data-tip]');
  document.addEventListener('mouseover', event => showTooltip(tipOf(event)));
  document.addEventListener('focusin', event => showTooltip(event.target.matches(':focus-visible') ? tipOf(event) : null));
  for (const name of ['focusout', 'pointerdown', 'scroll']) document.addEventListener(name, () => showTooltip(null), true);
}
