// Дашборд HH AutoApply v2 — без сборки, чистый JS.
// Флоу: «Все вакансии» (сбор) → «Топ вакансий» (подборка, ответы, отклик) → «Простые» (автоотклик) → «Чаты».
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get: k => { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* без localStorage */ } },
};
const api = async (path, body) => {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const d = await r.json();
  if (r.status === 404 && path.startsWith('/api/')) {
    // Страница новая (файлы берутся с диска), а сервер запущен старый
    alert('Дашборд обновился, а сервер запущен старый.\nЗакрой окно start.bat и запусти start.bat заново.');
    throw new Error(d.error);
  }
  if (!r.ok) { alert(d.error || 'Ошибка'); throw new Error(d.error); }
  return d;
};
// 1 вакансия, 2 вакансии, 5 вакансий
const plural = (n, one, few, many) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many}`;
const vacN = (n, adj = '') => plural(n, adj ? `${adj}ую вакансию` : 'вакансию', adj ? `${adj}ые вакансии` : 'вакансии', adj ? `${adj}ых вакансий` : 'вакансий');
const copyText = async t => { try { await navigator.clipboard.writeText(t); return true; } catch (e) { return false; } };

const TASK_RU = { collect: 'сбор', open_browser: 'браузер', apply: 'отклики', chats: 'чаты', chat_read: 'чтение чатов', chat_send: 'отправка в чаты' };
const GROUPS = [
  ['top', 'Идеально подходят', 'стек, уровень и задачи совпадают с резюме'],
  ['medium', 'Подходят средне', '1–2 расхождения'],
  ['stretch', 'Мало подходят, но похожи на мою специфику', 'требования завышены, но откликнуться можно'],
];

let tab = 'all', rows = [], picks = null, chats = [], letterTemplate = '', logAfter = 0;
const open = new Set();      // раскрытые карточки
const details = {};          // полные данные вакансий (анкета, описание)
const chosen = new Set();    // выбор во вкладке «Простые»
const flash = {};            // «Сохранено» под формой карточки — переживает перерисовку
let restOpen = false;        // раскрыта ли группа «Не вошли в топ»
let summaryOpen = false;     // раскрыт ли «Вывод нейронки»

// ---------------- данные ----------------
const byId = id => rows.find(r => r.id === id);
const isApplied = r => r && r.status === 'applied';
const pickOf = id => { for (const [g] of GROUPS) { const it = (picks?.[g] || []).find(x => x.id === id); if (it) return it; } return null; };
const activePicks = () => GROUPS.flatMap(([g]) => (picks?.[g] || []).filter(it => !it.struck));
// «Простые»: без анкеты и требования к письму, ещё без отклика и не из «Топ вакансий» (там свой шаг)
const simpleRows = () => rows.filter(r => r.simple && !isApplied(r) && !pickOf(r.id));

async function loadRows() { rows = await api('/api/vacancies'); render(); }
async function loadTop() { picks = await api('/api/top'); render(); }
async function loadChats() { chats = await api('/api/chats'); render(); }
const loadAll = () => Promise.all([loadRows(), loadTop(), loadChats()]);

// ---------------- состояние и журнал ----------------
const taskButtons = { collect: '#collectBtn', open_browser: '[data-act=open_browser]',
  chats: '#chatsScan', chat_read: '#chatsRead', chat_send: '#chatsSend' };

function showActivity(s) {
  const waiting = s.captcha || s.waiting_confirm;
  const message = s.offline ? 'Нет связи с приложением. Повторяю подключение…'
    : s.captcha ? 'Пауза · Пройди проверку в браузере'
    : s.waiting_confirm ? 'Пауза · Подтверди отклик в браузере'
    : s.task ? s.progress || TASK_RU[s.task] || s.task : '';
  const bar = $('#busy');
  bar.classList.toggle('idle', !message);
  bar.classList.toggle('waiting', !!waiting);
  bar.classList.toggle('offline', !!s.offline);
  if ($('#busyText').textContent !== message) $('#busyText').textContent = message;
  const count = message.split(' — ')[0].match(/(\d+) из (\d+)/);
  const stage = $('#stage');
  stage.hidden = !count || !+count[2];
  if (!stage.hidden) { stage.max = +count[2]; stage.value = +count[1]; }
  if (!s.task && !s.offline && poll.busy) {
    delete taskButtons.apply;
    taskButtons.chats = '#chatsScan';
  }
  const active = !waiting && taskButtons[s.task];
  $$('.processing').forEach(el => { if (!active || !el.matches(active)) el.classList.remove('processing'); });
  if (active) $(active)?.classList.add('processing');
  $('#collectBtn').textContent = s.task === 'collect' ? 'Сбор…' : 'Собрать';
}

async function poll() {
  try {
    const s = await api('/api/state?after=' + logAfter);
    showActivity(s);
    $('[data-act=stop]').hidden = !s.task;
    $('#status').innerHTML = `<span class="st-dot ${s.browser_open ? 'on' : ''}" title="Браузер ${s.browser_open ? 'открыт' : 'закрыт'}"></span>`
      + `браузер ${s.browser_open ? 'открыт' : 'закрыт'} <span class="st-sep">·</span> <b>${plural(s.applied_today, 'отклик', 'отклика', 'откликов')}</b> сегодня`;
    $('#confirm').hidden = !s.waiting_confirm;
    if (s.confirm_hint) $('#confirmText').textContent = s.confirm_hint;
    $('#captcha').hidden = !s.captcha;
    document.title = s.captcha ? 'КАПЧА — hh AutoApply' : 'hh AutoApply';
    if (!poll.modeSet) { $('#applyMode').value = store.get('applyMode') || s.apply_mode || 'confirm'; poll.modeSet = true; }
    $('#collectBtn').disabled = $('#clearBtn').disabled = !!s.task;
    if (s.log.length) {
      const box = $('#log'), atTop = box.scrollTop < 20, h0 = box.scrollHeight;
      for (const l of s.log) {  // приходят по возрастанию — новое встаёт сверху
        logAfter = l.id;
        const t = new Date(l.ts * 1000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
        box.insertAdjacentHTML('afterbegin', `<div class="l-${esc(l.level)}"><time>${t}</time>${esc(l.msg)}</div>`);
      }
      box.scrollTop = atTop ? 0 : box.scrollTop + box.scrollHeight - h0;
    }
    // Пока идёт работа — обновляем список раз в 5 с и сразу по окончании
    const wasBusy = poll.busy;
    poll.busy = !!s.task;
    if ((poll.busy && Date.now() - (poll.last || 0) > 5000) || (wasBusy && !poll.busy)) {
      poll.last = Date.now();
      loadAll();
    }
  } catch (e) { showActivity({ offline: true }); $('#status').textContent = 'Нет связи'; }
  setTimeout(poll, 1500);
}

// ---------------- отрисовка ----------------
function render() {
  const simple = simpleRows();
  const previousScroll = $('#list .cards')?.scrollTop || 0;
  const detailScroll = new Map($$('#list .vac-body').map(el => [el.parentElement.dataset.id, el.scrollTop]));
  $('#list').classList.toggle('browse', tab === 'all');
  $('#c-all').textContent = rows.length || '';
  $('#c-top').textContent = activePicks().length || '';
  $('#c-simple').textContent = simple.length || '';
  $('#c-chats').textContent = chats.filter(c => c.unread && ['invite', 'question', 'unknown'].includes(c.kind)).length || '';
  $$('.tab').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  $$('.bar').forEach(b => { b.hidden = b.dataset.bar !== tab; });
  for (const id of [...chosen]) if (!simple.some(r => r.id === id)) chosen.delete(id);
  $('#simpleCount').textContent = `Выбрано: ${chosen.size} из ${simple.length}`;
  $('#simpleApply').disabled = !chosen.size;
  renderSteps();
  syncFilters();

  // Карточки, в которых ты сейчас что-то вводишь, не перерисовываем — иначе пропадёт набранное
  const keep = new Map($$('#list [data-dirty]').map(el => [el.dataset.id, el]));
  const y = window.scrollY;
  $('#list').innerHTML = tab === 'all' ? renderAll() : tab === 'top' ? renderTop() : tab === 'simple' ? renderSimple(simple) : renderChats();
  for (const [id, el] of keep) {
    const now = $(`#list [data-id="${CSS.escape(id)}"]`);
    if (now) now.replaceWith(el);
  }
  if (previousScroll && $('#list .cards')) $('#list .cards').scrollTop = previousScroll;
  $$('#list .vac-body').forEach(b => {
    b.scrollTop = detailScroll.get(b.parentElement.dataset.id) || 0;
    updateForm(b.closest('.vac'));
  });
  window.scrollTo(0, y);
}

// Пустое состояние: короткая фраза; кнопки действий — только на своих местах (панель над списком)
const empty = text => `<div class="empty"><div>${text}</div></div>`;

// Шаги «Топ вакансий»: пройденный — с галочкой, текущий — подсвечен
function renderSteps() {
  const act = activePicks().map(it => byId(it.id)).filter(Boolean);
  const open = act.filter(r => !isApplied(r));
  const done = [act.length > 0, act.length > 0 && open.every(r => r.can_apply), act.length > 0 && !open.length];
  const cur = done.indexOf(false);
  $$('.stepper .step').forEach((el, i) => {
    el.classList.toggle('done', done[i]);
    el.classList.toggle('cur', i === cur);
    el.querySelector('.num').textContent = done[i] ? '✓' : i + 1;
  });
}

// Фильтры рядом с поиском: id выпадающего списка -> {значение: условие}
const hasQuiz = r => !!(r.q_count || r.has_tests);
const FILTERS = {
  kind: { plain: r => !hasQuiz(r) && !r.letter_hint, quiz: hasQuiz, mail: r => !!r.letter_hint },
  salary: { yes: r => !!r.salary_text, no: r => !r.salary_text },
  place: { remote: r => /удал/i.test(r.work_format || ''), office: r => /на месте/i.test(r.work_format || ''), hybrid: r => /гибрид/i.test(r.work_format || ''), none: r => !r.work_format },
};
// Метка «свежести» (core/freshness.py) -> название и пояснение; цвет — рамка слева у карточки (.m-<метка> в style.css)
const MARKS = {
  new: ['Новая', 'Создана не больше 7 дней назад. Похоже, действительно ищут сейчас'],
  raised: ['Поднятая', 'Создана от недели до 2 месяцев назад, дату публикации обновили. На hh выглядит новее, чем есть'],
  recreated: ['Пересозданная', 'У этой компании уже была вакансия почти с тем же текстом под другим номером'],
  long: ['Давно', 'Создана больше 60 дней назад. Может висеть для вида или для сбора резюме, но бывает, что ищут редкого специалиста'],
  none: ['Без метки', 'Дата создания неизвестна (появится, когда вакансия снова встретится при сборе) или вакансию давно не поднимали'],
};
const markOf = r => r.mark || 'none';
const marksOn = new Set();   // выбранные метки; пусто — видны все
function renderMarks() {
  $('#marks').innerHTML = Object.entries(MARKS).map(([m, [name, tip]]) => {
    const n = rows.filter(r => markOf(r) === m).length;
    return n || m !== 'none' || marksOn.has(m) ? `<button type="button" class="mark-chip m-${m}" data-mark="${m}" data-tip="${esc(tip)}" aria-pressed="${marksOn.has(m)}">${name} <b>${n}</b></button>` : '';
  }).join('');
}
const dayText = ts => new Date(ts * 1000).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' });
function markHTML(r) {
  const parts = [r.created_at && `создана ${dayText(r.created_at)}`, r.published_at && `поднята ${dayText(r.published_at)}`,
    r.twins && `${plural(r.twins, 'похожая была', 'похожие были', 'похожих было')} раньше`,
    r.responses && plural(r.responses, 'отклик', 'отклика', 'откликов')].filter(Boolean);
  const m = markOf(r);
  if (m === 'none' && !parts.length) return '';
  return `<div class="vac-mark m-${m}" title="${esc(MARKS[m][1])}">${m === 'none' ? '' : `<b>${MARKS[m][0]}</b>`}${parts.length ? `<span>${parts.join(' · ')}</span>` : ''}</div>`;
}
function syncFilters() {
  let any = !!$('#q').value.trim();
  for (const id of Object.keys(FILTERS)) { const on = !!$('#' + id).value; $('#' + id).classList.toggle('on', on); any ||= on; }
  $('#resetFilters').hidden = !any && !marksOn.size;
  renderMarks();
}
const passFilters = r => Object.entries(FILTERS).every(([id, f]) => !f[$('#' + id).value] || f[$('#' + id).value](r));
function renderAll() {
  const q = $('#q').value.trim().toLowerCase();
  const list = rows.filter(r => passFilters(r) && (!marksOn.size || marksOn.has(markOf(r))) && (!q || [r.title, r.company, ...(r.skills || [])].join(' ').toLowerCase().includes(q)));
  if (!rows.length) return empty('Вакансий пока нет. Войди в hh через «Браузер и вход», вставь ссылку поиска и нажми «Собрать»');
  return list.length ? `<div class="cards">${list.map(r => cardHTML(r)).join('')}</div>` : empty('Ничего не найдено');
}

function renderTop() {
  const p = picks;
  if (!rows.length) return empty('Сначала собери вакансии');
  if (!p || p.error || !GROUPS.some(([g]) => (p[g] || []).length)) {
    return empty(`${p?.error ? esc(p.error) + '<br>' : ''}Подборки пока нет. Скачай файл для нейронки, отправь его в чат с промптом и загрузи ответ.
      <span class="hint">Или попроси ИИ-агента сделать подборку по <code>AGENT.md</code></span>`);
  }
  const lead = (p.summary || '').split(/(?<=[.!?])\s/)[0];
  let html = p.summary ? `<details class="summary" ${summaryOpen ? 'open' : ''}><summary><b>Вывод нейронки</b>
      <span class="sum-lead">${esc(lead)}</span><span class="sum-more"></span></summary>
      <p>${esc(p.summary)}</p>${p.by ? `<div class="hint">${esc(p.by)} · ${esc(p.generated_at || '')}</div>` : ''}</details>` : '';
  for (const [g, title, hint] of GROUPS) {
    const items = (p[g] || []).filter(it => byId(it.id));
    if (!items.length) continue;
    const struck = items.filter(it => it.struck).length;
    html += `<section class="group"><h3 title="${esc(hint)}">${esc(title)} <span class="cnt">${items.length}${struck ? ` · вычеркнуто ${struck}` : ''}</span></h3>
      <div class="cards">${items.map((it, i) => cardHTML(byId(it.id), { pick: it, rank: i + 1 })).join('')}</div></section>`;
  }
  // Четвёртая группа: всё, что нейронка не взяла в топ (без отклика). Свёрнута, чтобы не мешать подборке
  const rest = rows.filter(r => !isApplied(r) && !pickOf(r.id));
  if (rest.length) {
    html += `<details class="group rest" ${restOpen ? 'open' : ''}><summary><h3 title="Не подходят по резюме или условиям">Не вошли в топ <span class="cnt">${rest.length}</span></h3></summary>
      <div class="cards">${rest.map(r => cardHTML(r)).join('')}</div></details>`;
  }
  return html;
}

function renderSimple(list) {
  if (!list.length) return empty('Простых вакансий нет. Простая — без анкеты и требования к письму, ещё без отклика и не из «Топ вакансий»');
  return `<div class="cards">${list.map(r => cardHTML(r, { select: true })).join('')}</div>`;
}

// Значки перед названием: что нужно для отклика (анкета / письмо) и статус. «Готова», простая и «нужны ответы» — без значка:
// анкета или ✉ сами говорят, что надо заполнить
// Подсказка по наведению — CSS-попап из data-tip
const ico = (cls, sym, tip) => `<span class="ico ${cls}" data-tip="${esc(tip)}">${sym}</span>`;
// Красный конверт: работодатель что-то просит в письме. В подсказке — фраза из описания, по которой мы это поняли
function mailIcon(r) {
  if (!r.letter_hint) return '';
  const why = r.letter_hint.length > 280 ? r.letter_hint.slice(0, 280).replace(/\s\S*$/, '') + '…' : r.letter_hint;
  return ico('t-mail', '✉\uFE0E', `Требования к письму\nПочему так решили, в описании есть фраза:\n«${why}»`);
}
function vacancyStatus(r) {
  const [tone, label] = isApplied(r) ? ['good', 'Отклик отправлен']
    : r.status === 'failed' ? ['bad', 'Ошибка отклика']
    : r.status === 'responded_before' ? ['', 'Уже откликались']
    : r.q_missing ? ['mid', 'Нужны ответы']
    : r.can_apply ? ['good', 'Можно откликнуться']
    : hasQuiz(r) ? ['mid', 'Анкета']
    : r.letter_hint ? ['mid', 'Нужно письмо'] : ['', 'Без анкеты'];
  return `<span class="vac-state ${tone}">${label}</span>`;
}

// Зарплата коротко для тега справа: «150–180 тыс ₽ на руки»; полный текст — в подсказке
function salaryHTML(t) {
  if (!t) return '';
  const num = re => { const m = t.match(re); return m ? Math.round(+m[1].replace(/\D/g, '') / 1000) : 0; };
  const from = num(/от\s*(\d[\d\s\u00a0]*)/), to = num(/до\s*(\d[\d\s\u00a0]*)/);
  const cur = (t.match(/[₽$€₸]/) || ['₽'])[0];
  const range = from && to ? (from === to ? `${from}` : `${from}–${to}`) : from ? `от ${from}` : to ? `до ${to}` : '';
  if (!range) return `<span class="pay" title="${esc(t)}">${esc(t)}</span>`;
  const tax = /на руки/.test(t) ? 'на руки' : /до вычета/.test(t) ? 'до вычета' : '';
  return `<span class="pay" title="${esc(t)}">${range} тыс ${cur}${tax ? `<small>${tax}</small>` : ''}</span>`;
}

function cardHTML(r, { pick = null, rank = 0, select = false } = {}) {
  const sub = [r.company, r.experience, r.work_format, r.area].filter(Boolean).map(esc).join(' · ');
  const notes = [r.llm_summary, r.status !== 'ready' && r.apply_note].filter(Boolean).map(esc).join(' · ');
  const cls = ['vac', 'm-' + markOf(r), open.has(r.id) && 'expanded', isApplied(r) && 'done', pick?.struck && 'struck', select && chosen.has(r.id) && 'sel'].filter(Boolean).join(' ');
  const lead = select ? `<input type="checkbox" class="choose" ${chosen.has(r.id) ? 'checked' : ''} aria-label="Выбрать">`
    : rank ? `<span class="rank">${rank}</span>` : '<span></span>';
  const side = salaryHTML(r.salary_text)
    + (pick ? `<button type="button" class="btn ghost small" data-strike="${pick.struck ? 0 : 1}">${pick.struck ? 'Вернуть' : 'Вычеркнуть'}</button>` : '');
  return `<div class="${cls}" data-id="${esc(r.id)}">
    <div class="vac-head">
      ${lead}
      <div><div class="vac-title">${mailIcon(r)}${esc(r.title)}</div>
        <div class="vac-sub">${sub}</div>
        ${markHTML(r)}
        ${pick?.why ? `<div class="why"><i>+</i>${esc(pick.why)}</div>` : ''}${pick?.risks ? `<div class="risk"><i>−</i>${esc(pick.risks)}</div>` : ''}
        ${notes ? `<div class="vac-sub">${notes}</div>` : ''}</div>
      <div class="vac-side">${side}${vacancyStatus(r)}</div>
    </div>
    ${open.has(r.id) ? `<div class="vac-body"><div class="detail-title">${esc(r.title)}<button type="button" class="btn ghost" data-dismiss aria-label="Закрыть вакансию">✕</button></div>${detailHTML(r)}</div>` : ''}
  </div>`;
}

function detailHTML(r) {
  const d = details[r.id];
  if (!d) { loadDetail(r.id); return '<div class="hint">загружаю…</div>'; }
  let html = `<div class="row"><a class="btn ghost small" href="${esc(r.url)}" target="_blank" rel="noopener">Открыть на hh ↗</a></div>`;
  if (r.letter_hint) html += `<div class="mailbox"><h4>Требование к сопроводительному письму</h4><div>${esc(r.letter_hint)}</div></div>`;
  if (d.skills?.length) html += `<h4>Ключевые навыки</h4><div class="chips">${d.skills.map(s => `<span class="chip">${esc(s)}</span>`).join('')}</div>`;
  if (d.requirements?.length) html += `<h4>Требования</h4><ul>${d.requirements.slice(0, 15).map(x => `<li>${esc(x)}</li>`).join('')}</ul>`;
  html += isApplied(r) ? sentHTML(d) : formHTML(d);
  if (d.description) html += `<h4>Описание</h4><div class="desc">${esc(d.description)}</div>`;
  return html;
}

// Что ушло с откликом: вопросы анкеты и ответы, только для чтения
const answerText = a => (Array.isArray(a) ? a : [a])
  .map(x => (x && typeof x === 'object' ? [x.option, x.text].filter(Boolean).join(': ') : x))
  .filter(x => x !== '' && x != null).join(', ');
function sentHTML(d) {
  const qs = d.questions || [];
  let html = qs.length ? `<h4>Анкета при отклике: ${qs.length} вопр.</h4><ol class="sent">${qs.map(q =>
    `<li><div class="qt">${esc(q.question)}</div><div class="ans">${esc(answerText(q.answer)) || '<span class="hint">без ответа</span>'}</div></li>`).join('')}</ol>`
    : `<div class="hint">${d.has_tests ? 'Анкета была на странице отклика, вопросы не сохранились.' : 'Анкеты не было.'}</div>`;
  if (d.letter && d.letter.trim()) html += `<h4>Письмо для этой вакансии</h4><div class="desc">${esc(d.letter)}</div>`;
  return html;
}

// ---------------- анкета: заполнить вручную и откликнуться ----------------
function formHTML(d) {
  const qs = d.questions || [];
  const own = !!(d.letter && d.letter.trim());
  if (!qs.length && !d.letter_hint && !own) {
    return `<div class="row"><button type="button" class="btn primary" data-apply-one>Откликнуться</button>
      <span class="hint">${d.has_tests ? 'Анкета соберётся при отклике.' : 'Анкеты нет.'}</span></div>`;
  }
  let html = qs.length ? `<h4>Анкета: ${qs.length} вопр.</h4>` : '';
  html += qs.map((q, i) => {
    const a = q.answer;
    const src = q.answer_source ? `<span class="src">${esc(q.answer_source)}</span>` : '';
    let input;
    if (q.type === 'radio' || q.type === 'checkbox') {
      const picked = (Array.isArray(a) ? a : [a]).map(x => (x && typeof x === 'object' ? x.option : x));
      const ctext = (Array.isArray(a) ? a : [a]).find(x => x && typeof x === 'object')?.text || '';
      input = (q.options || []).map(o => `<label><input type="${q.type}" name="q${esc(d.id)}_${i}" value="${esc(o)}" ${picked.includes(o) ? 'checked' : ''}> ${esc(o)}</label>`).join('');
      if ((q.customOptions || []).length) input += `<input type="text" data-custom placeholder="Текст для «${esc(q.customOptions[0])}»" value="${esc(ctext)}">`;
    } else if (q.type === 'unknown') {
      input = '<div class="hint">Вопрос не распознан — ответишь на странице отклика.</div>';
    } else {
      input = `<textarea rows="2">${esc(typeof a === 'string' ? a : '')}</textarea>`;
    }
    return `<div class="qa" data-i="${i}" data-type="${esc(q.type)}"><div class="qt">${i + 1}. ${esc(q.question)}<span class="req">*</span>${src}</div>${input}</div>`;
  }).join('');
  if (d.letter_hint || own) {
    html += `<h4>Письмо для этой вакансии</h4>
      <textarea class="letter" rows="7" placeholder="Выполни требование работодателя из блока выше">${esc(own ? d.letter : letterTemplate)}</textarea>`;
  }
  html += `<div class="row"><button type="button" class="btn ghost" data-save>Сохранить</button>
    <button type="button" class="btn primary" data-apply-one>Откликнуться</button>
    <span class="hint" data-form-hint></span></div>`;
  return html;
}

// Ответ на вопрос из формы карточки
function readAnswer(box, q) {
  if (q.type === 'radio' || q.type === 'checkbox') {
    const picked = [...box.querySelectorAll('input:checked')].map(x => x.value);
    const ctext = box.querySelector('[data-custom]')?.value.trim();
    const wrap = o => ((q.customOptions || []).includes(o) ? { option: o, text: ctext || '' } : o);
    return q.type === 'radio' ? (picked[0] ? wrap(picked[0]) : '') : picked.map(wrap);
  }
  return box.querySelector('textarea')?.value.trim() ?? q.answer;
}
const isEmpty = a => a === '' || a == null || (Array.isArray(a) && !a.length) || (typeof a === 'object' && !Array.isArray(a) && !String(a.text || '').trim());

function readForm(card) {
  const d = details[card.dataset.id];
  const questions = structuredClone(d.questions || []);
  card.querySelectorAll('.qa').forEach(box => {
    const q = questions[+box.dataset.i];
    if (q.type === 'unknown') return;
    const ans = readAnswer(box, q);
    if (JSON.stringify(ans) !== JSON.stringify(q.answer)) { q.answer = ans; q.answer_source = 'ты'; }
  });
  const letter = card.querySelector('.letter');
  return { questions, ...(letter ? { letter: letter.value } : {}) };
}

// «Откликнуться» активна, только когда на все обязательные вопросы есть ответ (и письмо под требование не пустое)
function updateForm(card) {
  const btn = card.querySelector('[data-apply-one]');
  if (!btn || !details[card.dataset.id]) return;
  const { questions, letter } = readForm(card);
  const missing = questions.filter(q => q.type !== 'unknown' && isEmpty(q.answer)).length;
  const r = byId(card.dataset.id);
  const letterBad = r?.letter_hint && (!letter?.trim() || letter.trim() === letterTemplate.trim());
  btn.disabled = !!(missing || letterBad);
  const hint = card.querySelector('[data-form-hint]');
  if (hint) hint.textContent = missing ? `Нет ответа на ${missing} вопр.` : letterBad ? 'Допиши письмо под требование работодателя' : (flash[card.dataset.id] || '');
}

async function loadDetail(id) {
  details[id] = await api('/api/vacancy/' + id);
  refreshCard(id);
}

function refreshCard(id) {
  const el = $(`#list .vac[data-id="${CSS.escape(id)}"]`);
  const r = byId(id);
  if (!el || !r) return;
  const pick = tab === 'top' ? pickOf(id) : null;
  const rank = Number(el.querySelector('.rank')?.textContent) || 0;
  const top = el.getBoundingClientRect().top;
  el.outerHTML = cardHTML(r, { pick, rank, select: tab === 'simple' });
  const now = $(`#list .vac[data-id="${CSS.escape(id)}"]`);
  if (now) { window.scrollBy(0, now.getBoundingClientRect().top - top); updateForm(now); }
}

async function saveForm(card) {
  const id = card.dataset.id;
  const res = await api('/api/vacancy/' + id, readForm(card));
  delete card.dataset.dirty;
  delete details[id];
  await loadRows();
  return res;
}

// ---------------- отклики ----------------
function startApply(ids, mode, extra = {}, source = '#topApply') {
  taskButtons.apply = source;
  return api('/api/action', { action: 'apply', ids, mode, ...extra });
}
const modeName = m => (m === 'auto' ? 'автоматически' : 'жму сам — «Откликнуться» в браузере нажимаешь ты');

$('#topApply').onclick = () => {
  const act = activePicks().map(it => byId(it.id)).filter(r => r && !isApplied(r));
  const ids = act.filter(r => r.can_apply).map(r => r.id);
  const skipped = act.length - ids.length;
  if (!ids.length) return alert(act.length ? 'Ни одна вакансия подборки ещё не готова: ответь на вопросы анкет (шаг 2) или заполни их в карточках.' : 'В подборке нет вакансий без отклика.');
  const mode = $('#applyMode').value;
  const msg = [`Откликнуться на ${vacN(ids.length)} из подборки? Режим: ${modeName(mode)}.`];
  if (skipped) msg.push(`Пропущу ${skipped}: у них нет ответов на вопросы или письма под требование.`);
  if (confirm(msg.join('\n\n'))) startApply(ids, mode);
};

$('#simpleApply').onclick = () => {
  const ids = [...chosen];
  if (!confirm(`Откликнуться автоматически на ${vacN(ids.length, 'прост')}?\n\nОтклик уйдёт от твоего имени с общим сопроводительным письмом.`)) return;
  startApply(ids, 'auto', { quick: true }, '#simpleApply');
};
$('#simpleAll').onclick = () => { simpleRows().forEach(r => chosen.add(r.id)); render(); };
$('#simpleNone').onclick = () => { chosen.clear(); render(); };

$('#applyMode').onchange = e => {
  store.set('applyMode', e.target.value);
  api('/api/action', { action: 'set_mode', mode: e.target.value });  // действует и на уже идущие отклики
};
$('#skipConfirm').onclick = () => api('/api/action', { action: 'skip_confirm' });

// ---------------- клики по списку ----------------
document.addEventListener('click', async e => {
  const t = e.target;
  if (!t.closest('.menu')) $$('.menu[open]').forEach(m => m.open = false);   // клик мимо меню «⋯» — закрыть
  if (t.closest('.menu-item')) t.closest('.menu').open = false;
  if (t.dataset.act) return api('/api/action', { action: t.dataset.act });
  if (t.dataset.tab) { tab = t.dataset.tab; store.set('tab', tab); return render(); }
  if (t.closest('[data-mark]')) {
    const m = t.closest('[data-mark]').dataset.mark;
    marksOn.has(m) ? marksOn.delete(m) : marksOn.add(m);
    render();
    return $(`#marks [data-mark="${m}"]`)?.focus({ preventScroll: true });
  }
  const card = t.closest('#list .vac');
  if (!card) return;
  const id = card.dataset.id;
  if (t.classList.contains('choose')) {
    t.checked ? chosen.add(id) : chosen.delete(id);
    card.classList.toggle('sel', t.checked);
    $('#simpleCount').textContent = `Выбрано: ${chosen.size} из ${simpleRows().length}`;
    $('#simpleApply').disabled = !chosen.size;
    return;
  }
  if (t.dataset.strike !== undefined) {
    const struck = t.dataset.strike === '1', it = pickOf(id);
    if (it) { if (struck) it.struck = true; else delete it.struck; }  // сразу на экране, сервер — следом
    render();
    return api('/api/top/strike', { id, struck });
  }
  if (t.dataset.save !== undefined) {
    flash[id] = 'Сохранено';
    await saveForm(card);
    return;
  }
  if (t.dataset.applyOne !== undefined) {
    const mode = $('#applyMode').value;
    const res = card.querySelector('.qa, .letter') ? await saveForm(card) : { can_apply: byId(id)?.can_apply };
    if (!res.can_apply) return alert('Сначала ответь на все вопросы анкеты' + (byId(id)?.letter_hint ? ' и напиши письмо под требование работодателя' : ''));
    if (confirm(`Откликнуться на «${byId(id)?.title}»? Режим: ${modeName(mode)}.`)) startApply([id], mode, {}, `[data-id="${CSS.escape(id)}"] [data-apply-one]`);
    return;
  }
  if (t.closest('[data-dismiss]') || (t.closest('.vac-head') && !t.closest('a, button, input'))) {
    if (card.dataset.dirty && !confirm('Закрыть без сохранения изменений?')) return;
    if (tab === 'all' && !open.has(id)) {
      for (const other of open) {
        const previous = document.querySelector(`#list .vac[data-id="${CSS.escape(other)}"]`);
        if (previous?.dataset.dirty) continue;
        open.delete(other);
        previous?.querySelector('.vac-body')?.remove();
        previous?.classList.remove('expanded');
      }
    }
    open.has(id) ? open.delete(id) : open.add(id);
    refreshCard(id);
    const selected = document.querySelector(`#list .vac[data-id="${CSS.escape(id)}"] .vac-head`);
    if (selected && tab === 'all') selected.scrollIntoView({block: 'nearest'});
  }
});
// Ввод в анкете: карточка помечается и не перерисовывается, кнопка «Откликнуться» включается по мере заполнения
document.addEventListener('input', e => {
  const card = e.target.closest('#list .vac-body')?.closest('.vac');
  if (!card) return;
  card.dataset.dirty = '1';
  delete flash[card.dataset.id];
  updateForm(card);
});
document.addEventListener('change', e => {
  const card = e.target.closest('#list .vac-body')?.closest('.vac');
  if (card) { card.dataset.dirty = '1'; updateForm(card); }
});
$('#q').oninput = render;
$('#resetFilters').onclick = () => {
  $('#q').value = '';
  marksOn.clear();
  for (const id of Object.keys(FILTERS)) { $('#' + id).value = ''; store.set('f-' + id, ''); }
  render();
};
// Журнал справа можно скрыть — вакансии займут всю ширину
const setLog = on => { document.body.classList.toggle('log-off', !on); store.set('log', on ? '1' : '0'); };
setLog(store.get('log') === '1');
$('#logBtn').onclick = () => setLog(document.body.classList.contains('log-off'));
$('#logClose').onclick = () => setLog(false);
for (const id of Object.keys(FILTERS)) {
  $('#' + id).value = store.get('f-' + id) || '';
  $('#' + id).onchange = () => { store.set('f-' + id, $('#' + id).value); render(); };
}
document.addEventListener('toggle', e => {
  if (e.target.classList?.contains('rest')) restOpen = e.target.open;
  if (e.target.classList?.contains('summary')) summaryOpen = e.target.open;
}, true);

// ---------------- шаг 1: сбор ----------------
$('#searchUrl').value = store.get('searchUrl') || '';
$('#pages').value = store.get('pages') || 10;
$('#collectBtn').onclick = () => {
  const url = $('#searchUrl').value.trim();
  if (!/^https:\/\/([\w-]+\.)*hh\.ru\/search\/vacancy/.test(url)) return alert('Вставь ссылку поиска вида https://hh.ru/search/vacancy?...');
  store.set('searchUrl', url); store.set('pages', $('#pages').value);
  api('/api/action', { action: 'collect', url, pages: +$('#pages').value });
};

$('#clearBtn').onclick = async () => {
  if (!confirm('Очистить весь список?\n\nУдалятся все вакансии, подборка «Топ вакансий» и чаты. ' +
    'Вакансии, на которые ты уже откликнулся, система запомнит, чтобы не откликнуться повторно.')) return;
  await api('/api/clear', {});
  chosen.clear(); open.clear();
  for (const k in details) delete details[k];
  loadAll();
};

// ---------------- обмен с нейронкой: шаги 1 и 2 вкладки «Топ вакансий» ----------------
let lastPrompt = '';
async function downloadFiles(files) {
  for (const f of files) {
    const a = document.createElement('a');
    a.href = '/exports/' + encodeURIComponent(f.name);
    a.download = f.name;
    document.body.appendChild(a); a.click(); a.remove();
    await new Promise(r => setTimeout(r, 700));  // браузер не любит пачку скачиваний одновременно
  }
}
async function showExport(title, res, next) {
  lastPrompt = res.prompt;
  const copied = await copyText(res.prompt);
  await downloadFiles(res.files);
  const total = res.files.reduce((s, f) => s + f.count, 0);
  $('#exportTitle').textContent = title;
  $('#exportInfo').innerHTML = `<p>Вакансий: <b>${total}</b>, файлов: <b>${res.files.length}</b>. ${copied ? 'Промпт скопирован.' : 'Промпт не скопировался — нажми кнопку ниже.'}</p>` +
    res.files.map(f => `<div><a href="/exports/${encodeURIComponent(f.name)}" download>${esc(f.name)}</a> — ${f.count} вакансий</div>`).join('') +
    '<p class="hint">Проверь в ответе нейронки, что она увидела столько же вакансий: большие файлы иногда обрезаются.</p>';
  $('#exportNext').textContent = next;
  $('#exportDlg').showModal();
}
$('#copyPrompt').onclick = async () => { if (await copyText(lastPrompt)) alert('Промпт скопирован'); };

$('#topExport').onclick = async () => {
  if (!rows.some(r => !isApplied(r))) return alert('Нечего отбирать: собери вакансии.');
  showExport('Скачано для подборки', await api('/api/top/export', {}), 'Нажми «Загрузить подборку» и выбери все файлы ответа разом.');
};
$('#answersExport').onclick = async () => {
  const ids = activePicks().map(it => byId(it.id)).filter(r => r && !isApplied(r) && (r.q_count || r.has_tests || r.letter_hint)).map(r => r.id);
  if (!activePicks().length) return alert('Сначала получи подборку (шаг 1).');
  if (!ids.length) return alert('В подборке нет вакансий с анкетой или требованием к письму — можно сразу откликаться (шаг 3).');
  showExport('Скачано для ответов', await api('/api/answers/export', { ids }), 'Нажми «Загрузить ответы» и выбери все файлы ответа разом.');
};

const readFiles = async input => { const texts = await Promise.all([...input.files].map(f => f.text())); input.value = ''; return texts; };
$('#topImport').onchange = async e => {
  const texts = await readFiles(e.target);
  if (!texts.length) return;
  const r = await api('/api/top/import', { texts });
  alert(`Подборка загружена: ${r.saved.top} + ${r.saved.medium} + ${r.saved.stretch} вакансий.` +
    (r.dropped_ids.length ? `\nОтброшено неизвестных id: ${r.dropped_ids.length}.` : '') +
    '\n\nДальше: прочитай подборку, вычеркни лишнее и переходи к шагу 2 «Ответы».');
  loadTop();
};
$('#answersImport').onchange = async e => {
  const texts = await readFiles(e.target);
  if (!texts.length) return;
  const r = await api('/api/answers/import', { texts });
  alert([`Ответы загружены: вакансий ${r.vacancies || 0}, ответов на вопросы ${r.answers || 0}.`,
    `Готовы к отклику: ${r.ready || 0}, нужны ответы: ${r.needs_answers || 0}.`,
    r.unknown_ids ? `Отброшено чужих id: ${r.unknown_ids}.` : '',
    r.needs_answers ? 'Недостающие ответы заполни в карточках вакансий.' : '',
    'Дальше: шаг 3 «Откликнуться на все».'].filter(Boolean).join('\n'));
  for (const k in details) delete details[k];
  loadRows();
};

// ---------------- общее сопроводительное письмо ----------------
api('/api/letter').then(d => { letterTemplate = d.text; });
$('#letterBtn').onclick = async () => {
  letterTemplate = (await api('/api/letter')).text;
  $('#letterText').value = letterTemplate;
  $('#letterInfo').textContent = '';
  $('#letterDlg').showModal();
};
$('#letterSave').onclick = async () => {
  await api('/api/letter', { text: $('#letterText').value });
  letterTemplate = $('#letterText').value.trim();
  $('#letterInfo').textContent = 'Сохранено';
};

// ---------------- чаты ----------------
const CHAT_KIND = { invite: 'приглашение', question: 'вопрос', unknown: 'непонятно', reject: 'отказ', auto: 'автоответ', own: 'твоё сообщение' };
// Значок вида чата: зелёный — приглашение, фиолетовый — вопрос, жёлтый — непонятно, серые — отказ / автоответ / твоё
const CHAT_ICO = { invite: '✓', question: '?', unknown: '…', reject: '✕', auto: '↺', own: '↗' };
const WAITING = ['invite', 'question', 'unknown'];
const chatHost = () => (rows[0]?.url || 'https://hh.ru/').split('/vacancy/')[0].replace(/\/$/, '');
function chatHTML(c) {
  const tip = `${CHAT_KIND[c.kind] || c.kind}${c.reason ? ': ' + c.reason : ''}${c.closed_at ? ' · прочитано системой' : ''}`;
  const waiting = WAITING.includes(c.kind) && !c.closed_at;
  const when = t => new Date(t * 1000).toLocaleString('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const icon = c.sent_at ? ico('k-sent', '✓', 'ответ отправлен ' + when(c.sent_at) + ' — второй раз отправлять не нужно')
    : ico('k-' + c.kind, CHAT_ICO[c.kind] || '•', tip);
  return `<div class="chat ${c.closed_at ? 'closed' : ''} ${c.sent_at ? 'sent' : ''}" data-id="${esc(c.id)}">
    <div class="chat-head"><span class="icons">${icon}</span>
      <span class="who">${esc(c.company)}</span><span class="chat-vac">${esc(c.title)}</span>
      ${c.sent_at ? `<span class="sent-tag">Отправлено ${esc(when(c.sent_at))}</span>` : ''}</div>
    <a class="btn ghost small" href="${esc(chatHost() + '/chat/' + c.id)}" target="_blank" rel="noopener">Открыть чат ↗</a>
    <div class="msg">${esc(c.message)}</div>
    ${c.sent_at ? `<div class="sent-reply"><span class="hint">Твой ответ</span><div class="m me">${esc(c.sent_text || '')}</div></div>`
      : waiting ? replyHTML(c) : ''}
  </div>`;
}
// Окно ответа: переписка (если прочитана), варианты ответа из чата, текст ответа
function replyHTML(c) {
  const th = c.thread || [];
  let html = '<div class="reply">';
  if (th.length) html += `<details class="thread"><summary>Переписка · ${plural(th.length, 'сообщение', 'сообщения', 'сообщений')}</summary>
    ${th.map(m => `<div class="m ${m.me ? 'me' : ''}">${esc(m.text)}</div>`).join('')}</details>`;
  if ((c.options || []).length) html += `<div class="opts"><span class="hint">Варианты ответа:</span>${c.options.map(o =>
    `<label class="opt"><input type="radio" name="opt${esc(c.id)}" value="${esc(o)}" ${c.reply_option === o ? 'checked' : ''}><span>${esc(o)}</span></label>`).join('')}</div>`;
  html += `<textarea rows="3" placeholder="Ответ работодателю — впиши сам или загрузи ответы нейронки">${esc(c.reply || '')}</textarea>
    <div class="row"><button type="button" class="btn ghost small" data-chat-save>Сохранить</button>
      <button type="button" class="btn ghost small" data-chat-copy>Скопировать</button>
      <button type="button" class="btn small" data-chat-send>Отправить</button>
      <span class="hint" data-chat-hint>${c.reply_by ? 'черновик: ' + esc(c.reply_by) : th.length ? '' : 'переписка не прочитана — видно только последнее сообщение'}</span></div></div>`;
  return html;
}
function renderChats() {
  if (!chats.length) return empty('Чаты ещё не проверялись. «Проверить чаты» прочитает список и ничего не откроет');
  const keep = chats.filter(c => WAITING.includes(c.kind) && !c.closed_at && !c.sent_at && (c.unread || c.read_at));
  const answered = chats.filter(c => c.sent_at);
  const close = chats.filter(c => ['reject', 'auto'].includes(c.kind) && !c.closed_at);
  const closed = chats.filter(c => c.closed_at).slice(0, 50);
  const group = (title, list, none) => `<section class="group"><h3>${title} <span class="cnt">${list.length}</span></h3>${list.length ? `<div class="cards">${list.map(chatHTML).join('')}</div>` : `<div class="hint none">${none}</div>`}</section>`;
  return group('Ждут ответа', keep, 'Новых нет') +
    (answered.length ? group('Ты ответил', answered, '') : '') +
    group('Отказы и автоответы', close, 'Нечего закрывать') +
    group('Прочитано системой', closed, '—');
}
$('#chatsScan').onclick = () => api('/api/action', { action: 'chats' });
$('#chatsRead').onclick = () => {
  const n = chats.filter(c => WAITING.includes(c.kind) && !c.closed_at).length;
  if (!n) return alert('Нет чатов, где ждут ответа: сначала «Проверить чаты»');
  if (confirm(`Открыть ${plural(n, 'чат', 'чата', 'чатов')} и прочитать переписку и варианты ответа?\n\nНа hh эти чаты станут прочитанными. Ничего не пишу и не отправляю.`))
    api('/api/action', { action: 'chat_read' });
};
$('#chatsSend').onclick = async () => {
  // несохранённые правки в окнах сначала сохраняем
  for (const box of document.querySelectorAll('#list .chat[data-dirty]')) {
    await api('/api/chat/' + box.dataset.id, { ...readReply(box), by: 'ты' });
    delete box.dataset.dirty;
  }
  await loadChats();
  const list = chats.filter(c => !c.sent_at && ((c.reply || '').trim() || (c.reply_option || '').trim()));
  if (!list.length) return alert('Нет ответов для отправки: впиши ответ под чатом или загрузи ответы нейронки');
  const lines = list.map(c => `• ${c.company}: ${c.reply_option ? `«${c.reply_option}» ` : ''}${(c.reply || '').slice(0, 80)}${(c.reply || '').length > 80 ? '…' : ''}`);
  if (confirm(`Отправить ${plural(list.length, 'ответ', 'ответа', 'ответов')} в чаты hh?\n\n${lines.join('\n')}`))
    api('/api/action', { action: 'chat_send', ids: list.map(c => c.id) });
};
$('#chatsExport').onclick = async () => {
  showExport('Скачано для ответов в чатах', await api('/api/chats/export', {}), 'Нажми «Загрузить ответы» и выбери файл ответа.');
};
$('#chatsImport').onchange = async e => {
  const texts = await readFiles(e.target);
  if (!texts.length) return;
  const r = await api('/api/chats/import', { texts });
  alert(`Ответы загружены: ${r.saved}.` + (r.unknown ? `\nЧужих id: ${r.unknown}.` : '') +
    (r.bad_option ? `\nВариантов не из списка чата: ${r.bad_option} — они сброшены.` : '') + '\n\nПроверь ответы в окнах под чатами.');
  loadChats();
};
// Окно ответа: сохранить черновик, скопировать
const readReply = box => ({ reply: box.querySelector('.reply textarea').value.trim(), option: box.querySelector('.opts input:checked')?.value || '' });
document.addEventListener('click', async e => {
  const box = e.target.closest('#list .chat');
  if (!box) return;
  const hint = box.querySelector('[data-chat-hint]');
  if (e.target.dataset.chatSave !== undefined) {
    await api('/api/chat/' + box.dataset.id, { ...readReply(box), by: 'ты' });
    delete box.dataset.dirty;
    hint.textContent = 'Сохранено';
    loadChats();
  }
  if (e.target.dataset.chatSend !== undefined) {
    const { reply, option } = readReply(box);
    if (!reply && !option) return alert('Ответ пустой');
    const who = box.querySelector('.who')?.textContent || 'работодатель';
    if (!confirm(`Отправить в чат hh — ${who}?\n\n` + (option ? `Вариант: «${option}»\n` : '') + (reply ? `Текст: ${reply}` : ''))) return;
    await api('/api/chat/' + box.dataset.id, { reply, option, by: box.dataset.dirty ? 'ты' : (chats.find(c => c.id === box.dataset.id)?.reply_by || 'ты') });
    delete box.dataset.dirty;
    hint.textContent = 'Отправляю… смотри журнал';
    api('/api/action', { action: 'chat_send', ids: [box.dataset.id] });
  }
  if (e.target.dataset.chatCopy !== undefined) {
    const { reply, option } = readReply(box);
    if (!reply && !option) return alert('Ответ пустой');
    if (await copyText(reply)) hint.textContent = option ? `Скопировано. В чате выбери «${option}» и вставь текст` : 'Скопировано — вставь в чат';
  }
});
document.addEventListener('input', e => { const box = e.target.closest('#list .chat'); if (box) box.dataset.dirty = '1'; });
$('#chatsClose').onclick = () => {
  const n = chats.filter(c => ['reject', 'auto'].includes(c.kind) && !c.closed_at).length;
  if (!confirm(`Открыть отказы и автоответы${n ? ` (${n} по последней проверке)` : ''}, чтобы они стали прочитанными?\n` +
    'Список перед этим перечитается. Приглашения, вопросы и непонятное не трогаю.')) return;
  taskButtons.chats = '#chatsClose';
  api('/api/action', { action: 'chats', close: true });
};

// ---------------- Анализ требований: какие ключевые навыки чаще просят в собранных вакансиях ----------------
let skillStats = [];
function computeSkills(vacs) {
  const map = new Map();  // нормализованное имя -> {name, count}
  for (const v of vacs) {
    const seen = new Set();
    for (const s of v.skills || []) {
      const key = s.trim().toLowerCase().replace(/\s+/g, ' ');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const e = map.get(key) || { name: s.trim(), count: 0 };
      e.count++;
      map.set(key, e);
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru'));
}
function skillItems(limit) {
  const f = $('#skillsFilter').value.trim().toLowerCase();
  const items = skillStats.filter(s => !f || s.name.toLowerCase().includes(f));
  return limit ? items.slice(0, +$('#skillsTop').value || items.length) : items;
}
const pct = n => Math.round(n / (skillStats.vacs || 1) * 100);
function renderSkills() {
  const items = skillItems(false);
  const max = skillStats[0]?.count || 1;
  $('#skillsTable').innerHTML = items.length ? `<table class="skills">${items.map((s, i) => `
    <tr data-skill="${esc(s.name)}" title="Показать вакансии с этим навыком"><td class="n">${i + 1}</td><td class="nm">${esc(s.name)}</td>
      <td class="meter"><span style="width:${Math.round(s.count / max * 100)}%"></span></td>
      <td class="c">${s.count}</td><td class="p">${pct(s.count)}%</td></tr>`).join('')}</table>`
    : empty('Нет навыков');
}
$('#skillsBtn').onclick = () => {
  if (!rows.length) return alert('Список пуст — сначала собери вакансии');
  skillStats = computeSkills(rows);
  skillStats.vacs = rows.length;
  const noSkills = rows.filter(v => !(v.skills || []).length).length;
  $('#skillsTitle').textContent = `Анализ требований: ${plural(skillStats.length, 'навык', 'навыка', 'навыков')} · вакансий в списке: ${rows.length}`;
  $('#skillsHint').textContent = 'Считаются «Ключевые навыки» из вакансий hh: сколько вакансий просит навык и какая это доля. Нажми на навык — откроются вакансии с ним.' +
    (noSkills ? ` Без указанных навыков вакансий: ${noSkills}.` : '');
  $('#skillsFilter').value = '';
  renderSkills();
  $('#skillsDlg').showModal();
};
$('#skillsFilter').oninput = renderSkills;
$('#copySkillsList').onclick = async () => {
  const t = skillItems(true).map((s, i) => `${i + 1}. ${s.name} — ${s.count} (${pct(s.count)}%)`).join('\n');
  if (await copyText(t)) alert('Скопировано списком');
};
$('#copySkillsComma').onclick = async () => {
  if (await copyText(skillItems(true).map(s => s.name).join(', '))) alert('Скопировано через запятую');
};
$('#skillsTable').onclick = e => {
  const tr = e.target.closest('tr[data-skill]');
  if (!tr) return;
  $('#q').value = tr.dataset.skill;
  $('#skillsDlg').close();
  tab = 'all'; store.set('tab', tab);
  render();
};

tab = ['all', 'top', 'simple', 'chats'].includes(store.get('tab')) ? store.get('tab') : 'all';
loadAll();
poll();
