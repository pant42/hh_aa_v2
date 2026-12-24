// Фоновая работа сервера: запуск, ход, остановка. Сервер опрашивается раз в полторы секунды.
import { api, quietApi } from './api.js';
import { appendLog, lastLogId } from './log.js';
import { changed, loadAll, state } from './state.js';
import { $, $$ } from './util.js';

const POLL_MS = 1500, RELOAD_MS = 5000;
const TASKS = {
  collect: 'Собираю вакансии', open_browser: 'Открываю браузер', apply: 'Откликаюсь',
  chats: 'Проверяю чаты', chat_read: 'Читаю переписку', chat_send: 'Отправляю ответы',
};

let started = {};  // какой кнопкой запущена работа: у одной задачи их бывает несколько
let timer, wasBusy = false, reloadedAt = 0;

/** button — значение data-job у кнопки, которая должна светиться, пока идёт работа. */
export async function startJob(action, params = {}, button = action) {
  started = { task: action, button };
  await api('/api/action', { action, ...params });
  poll();
}

const setServer = (action, params) => api('/api/action', { action, ...params });
export const setApplyMode = mode => setServer('set_mode', { mode });

function describe(server) {
  if (server.offline) return ['offline', 'Нет связи с приложением. Повторяю подключение…'];
  if (server.captcha) return ['waiting', 'Пауза · Пройди проверку в браузере'];
  if (server.waiting_confirm) return ['waiting', 'Пауза · Подтверди отклик в браузере'];
  return ['', server.task ? server.progress || TASKS[server.task] || server.task : ''];
}

function showActivity(server) {
  const [tone, text] = describe(server);
  $('#activity').hidden = !text;
  $('#activity').className = `activity ${tone}`;
  if ($('#activityText').textContent !== text) $('#activityText').textContent = text;
  $('#stopBtn').hidden = !server.task;

  const [, done, total] = text.split(' — ')[0].match(/(\d+) из (\d+)/) || [];
  const bar = $('#activityBar');
  bar.hidden = !+total;
  if (+total) { bar.max = total; bar.value = done; }

  const active = !tone && server.task && (started.task === server.task ? started.button : server.task);
  $$('[data-job]').forEach(button => button.classList.toggle('working', button.dataset.job === active));
  $$('[data-idle]').forEach(button => { button.disabled = !!server.task; });
}

/** «12 из 200»: сколько откликов ушло сегодня и дневной лимит из config/profile.toml. */
function showQuota({ offline, applied_today: today, daily_limit: limit }) {
  if (offline) return;  // пока нет связи, остаётся последнее известное число
  const box = $('#quota'), full = today >= limit;
  box.hidden = false;
  box.classList.toggle('full', full);
  $('#quotaCount').textContent = limit ? `${today} из ${limit}` : today;
  box.dataset.tip = `Отклики, отправленные через приложение с полуночи. ${full ? 'Лимит на сегодня исчерпан, продолжить можно после полуночи'
    : 'Когда наберётся лимит, отклики остановятся до завтра'}. Лимит меняется в config/profile.toml: daily_limit`;
}

function showStatus(server) {
  $('#browserDot').classList.toggle('on', !!server.browser_open);
  $('#statusText').textContent = server.offline ? 'Нет связи' : `Браузер ${server.browser_open ? 'открыт' : 'закрыт'}`;
  showQuota(server);
  $('#captcha').hidden = !server.captcha;
  $('#confirm').hidden = !server.waiting_confirm;
  $('#confirmText').textContent = server.confirm_hint || 'Всё заполнено. Проверь анкету в окне браузера и нажми там «Откликнуться».';
  $('#outdated').hidden = server.offline || 'daily_limit' in server;  // страница берётся с диска, а сервер мог остаться старым
  document.title = server.captcha ? 'КАПЧА — hh AutoApply' : 'hh AutoApply';
}

/** Кнопки могли появиться заново после перерисовки — вернуть им вид текущей работы. */
export const refreshActivity = () => showActivity(state.server);

export async function poll() {
  clearTimeout(timer);
  try {
    const server = await quietApi(`/api/state?after=${lastLogId()}`);
    state.server = server;
    if (!state.mode) { state.mode = server.apply_mode; changed(); }
    showStatus(server);
    refreshActivity();
    appendLog(server.log);

    const busy = !!server.task;
    const due = busy && Date.now() - reloadedAt > RELOAD_MS;
    if (due || (wasBusy && !busy)) { reloadedAt = Date.now(); await loadAll(); }
    wasBusy = busy;
  } catch {
    state.server = { offline: true };
    showStatus(state.server);
    refreshActivity();
  }
  clearTimeout(timer);
  timer = setTimeout(poll, POLL_MS);
}

export function initJobs() {
  $('#stopBtn').onclick = () => setServer('stop');
  $('#skipConfirm').onclick = () => setServer('skip_confirm');
  $('#openBrowser').onclick = () => startJob('open_browser');
}
