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

const TASK_RU = { collect: 'сбор', open_browser: 'браузер', apply: 'отклики', chats: 'чаты' };
const GROUPS = [
  ['top', 'Идеально подходят', 'стек, уровень и задачи совпадают с резюме'],
  ['medium', 'Подходят средне', '1–2 расхождения'],
  ['stretch', 'Мало подходят, но похожи на мою специфику', 'требования завышены, но откликнуться можно'],
];

let tab = 'all', rows = [], picks = null, chats = [], letterTemplate = '', logAfter = 0;
const open = new Set();      // раскрытые карточки
const details = {};          // полные данные вакансий (анкета, описание)
const chosen = new Set();    // выбор во вкладке «Простые»
const flash = {};
let restOpen = false;         // раскрыта ли группа «Не вошли в топ»            // «Сохранено» под формой карточки — переживает перерисовку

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
async function poll() {
  try {
    const s = await api('/api/state?after=' + logAfter);
    $('#busy').classList.toggle('idle', !s.task);
    $('#busyText').textContent = !s.task ? 'свободен'
      : s.captcha ? 'пауза: пройди капчу в браузере' : (s.progress || `${TASK_RU[s.task] || s.task}…`);
    $('#status').innerHTML = `браузер: ${s.browser_open ? 'открыт' : 'закрыт'} · откликов сегодня: <b>${s.applied_today}</b>`;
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
  } catch (e) { /* сервер перезапускается */ }
  setTimeout(poll, 1500);
}

// ---------------- отрисовка ----------------
function render() {
  const simple = simpleRows();
  $('#c-all').textContent = rows.length || '';
  $('#c-top').textContent = activePicks().length || '';
  $('#c-simple').textContent = simple.length || '';
  $('#c-chats').textContent = chats.filter(c => c.unread && ['invite', 'question', 'unknown'].includes(c.kind)).length || '';
  $$('.tab').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  $$('.bar').forEach(b => { b.hidden = b.dataset.bar !== tab; });
  for (const id of [...chosen]) if (!simple.some(r => r.id === id)) chosen.delete(id);
  $('#simpleCount').textContent = `Выбрано: ${chosen.size} из ${simple.length}`;
  $('#simpleApply').disabled = !chosen.size;

  // Карточки, в которых ты сейчас что-то вводишь, не перерисовываем — иначе пропадёт набранное
  const keep = new Map($$('#list .vac[data-dirty]').map(el => [el.dataset.id, el]));
  const y = window.scrollY;
  $('#list').innerHTML = tab === 'all' ? renderAll() : tab === 'top' ? renderTop() : tab === 'simple' ? renderSimple(simple) : renderChats();
  for (const [id, el] of keep) {
    const now = $(`#list .vac[data-id="${CSS.escape(id)}"]`);
    if (now) now.replaceWith(el);
  }
  $$('#list .vac-body').forEach(b => updateForm(b.closest('.vac')));
  window.scrollTo(0, y);
}

const empty = text => `<div class="empty">${text}</div>`;

// Фильтры рядом с поиском: id выпадающего списка -> {значение: условие}
const hasQuiz = r => !!(r.q_count || r.has_tests);
const FILTERS = {
  kind: { plain: r => !hasQuiz(r) && !r.letter_hint, quiz: hasQuiz, mail: r => !!r.letter_hint },
  salary: { yes: r => !!r.salary_text, no: r => !r.salary_text },
  place: { remote: r => /удал/i.test(r.work_format || ''), office: r => /на месте/i.test(r.work_format || ''), hybrid: r => /гибрид/i.test(r.work_format || ''), none: r => !r.work_format },
};
const passFilters = r => Object.entries(FILTERS).every(([id, f]) => !f[$('#' + id).value] || f[$('#' + id).value](r));
function renderAll() {
  const q = $('#q').value.trim().toLowerCase();
  const list = rows.filter(r => passFilters(r) && (!q || [r.title, r.company, ...(r.skills || [])].join(' ').toLowerCase().includes(q)));
  if (!rows.length) return empty('Пусто. Нажми «Браузер и вход» и войди в hh, затем вставь ссылку поиска и нажми «Собрать вакансии».');
  return list.map(r => cardHTML(r)).join('') || empty('Ничего не найдено');
}

function renderTop() {
  const p = picks;
  if (!rows.length) return empty('Сначала собери вакансии.');
  if (!p || p.error || !GROUPS.some(([g]) => (p[g] || []).length)) {
    return empty(`${p?.error ? esc(p.error) + '<br><br>' : ''}Подборки пока нет.<br><br>
      «Скачать для подборки» → отправь файл и промпт в чат нейронки → «Загрузить подборку».<br>
      Или попроси ИИ-агента с доступом к папке приложения сделать подборку по <code>AGENT.md</code>.`);
  }
  let html = p.summary ? `<div class="summary"><b>Вывод нейронки</b>${p.by ? ` <span class="hint">· ${esc(p.by)} · ${esc(p.generated_at || '')}</span>` : ''}<p>${esc(p.summary)}</p></div>` : '';
  for (const [g, title, hint] of GROUPS) {
    const items = (p[g] || []).filter(it => byId(it.id));
    if (!items.length) continue;
    const struck = items.filter(it => it.struck).length;
    html += `<section class="group"><h3>${esc(title)} <span class="hint">${items.length}${struck ? ` · вычеркнуто ${struck}` : ''} · ${esc(hint)}</span></h3>
      ${items.map((it, i) => cardHTML(byId(it.id), { pick: it, rank: i + 1 })).join('')}</section>`;
  }
  // Четвёртая группа: всё, что нейронка не взяла в топ (без отклика). Свёрнута, чтобы не мешать подборке
  const rest = rows.filter(r => !isApplied(r) && !pickOf(r.id));
  if (rest.length) {
    html += `<details class="group rest" ${restOpen ? 'open' : ''}><summary><h3>Не вошли в топ <span class="hint">${rest.length} · не подходят по резюме или условиям</span></h3></summary>
      ${rest.map(r => cardHTML(r)).join('')}</details>`;
  }
  return html;
}

function renderSimple(list) {
  if (!list.length) return empty('Простых вакансий нет. Простая — без анкеты и без требования к письму, ещё без отклика и не из «Топ вакансий».');
  return list.map(r => cardHTML(r, { select: true })).join('');
}

// Значки перед названием: что нужно для отклика (анкета / письмо) и статус. «Готова», простая и «нужны ответы» — без значка:
// анкета или ✉ сами говорят, что надо заполнить
// Подсказка по наведению — CSS-попап из data-tip
const ico = (cls, sym, tip) => `<span class="ico ${cls}" data-tip="${esc(tip)}">${sym}</span>`;
const STATUS_ICO = {
  failed: ['✕', 'Ошибка отклика: подробности под названием, можно попробовать снова'],
  applied: ['➜', 'Откликнулись: отклик отправлен, анкету можно посмотреть в карточке'],
};
function iconsHTML(r) {
  const out = [];
  if (r.q_count) out.push(ico('t-quiz', '✎', `Анкета: ${plural(r.q_count, 'вопрос', 'вопроса', 'вопросов')} перед откликом`));
  else if (r.has_tests) out.push(ico('t-quiz', '✎', 'Анкета: есть, вопросы соберутся при отклике'));
  if (r.letter_hint) out.push(ico('t-mail', '✉', 'Требование к письму: ' + (r.letter_hint.length > 220 ? r.letter_hint.slice(0, 220) + '…' : r.letter_hint)));
  const st = STATUS_ICO[r.status];
  if (st) out.push(ico('s-' + r.status, st[0], st[1]));
  return `<span class="icons">${out.join('')}</span>`;
}

function cardHTML(r, { pick = null, rank = 0, select = false } = {}) {
  const sub = [r.company, r.salary_text || 'ЗП не указана', r.experience, r.work_format, r.area].filter(Boolean).map(esc).join(' · ');
  const notes = [r.llm_summary, r.status !== 'ready' && r.apply_note].filter(Boolean).map(esc).join(' · ');
  const cls = ['vac', isApplied(r) && 'done', pick?.struck && 'struck', select && chosen.has(r.id) && 'sel'].filter(Boolean).join(' ');
  const lead = select ? `<input type="checkbox" class="choose" ${chosen.has(r.id) ? 'checked' : ''} aria-label="Выбрать">`
    : rank ? `<span class="rank">${rank}</span>` : '<span></span>';
  const side = pick ? `<button type="button" class="btn small" data-strike="${pick.struck ? 0 : 1}">${pick.struck ? 'Вернуть' : 'Вычеркнуть'}</button>` : '';
  return `<div class="${cls}" data-id="${esc(r.id)}">
    <div class="vac-head">
      ${lead}
      <div><div class="vac-title">${iconsHTML(r)}${esc(r.title)}</div>
        <div class="vac-sub">${sub}</div>
        ${pick?.why ? `<div class="why">${esc(pick.why)}</div>` : ''}${pick?.risks ? `<div class="risk">Риски: ${esc(pick.risks)}</div>` : ''}
        ${notes ? `<div class="vac-sub">${notes}</div>` : ''}</div>
      <div class="vac-side">${side}</div>
    </div>
    ${open.has(r.id) ? `<div class="vac-body">${detailHTML(r)}</div>` : ''}
  </div>`;
}

function detailHTML(r) {
  const d = details[r.id];
  if (!d) { loadDetail(r.id); return '<div class="hint">загружаю…</div>'; }
  let html = `<div class="row"><a class="btn" href="${esc(r.url)}" target="_blank" rel="noopener">Открыть на hh</a></div>`;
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
  html += `<div class="row"><button type="button" class="btn" data-save>Сохранить</button>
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
function startApply(ids, mode, extra = {}) {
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
  startApply(ids, 'auto', { quick: true });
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
  if (t.dataset.act) return api('/api/action', { action: t.dataset.act });
  if (t.dataset.tab) { tab = t.dataset.tab; store.set('tab', tab); return render(); }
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
    if (confirm(`Откликнуться на «${byId(id)?.title}»? Режим: ${modeName(mode)}.`)) startApply([id], mode);
    return;
  }
  if (t.closest('.vac-head') && !t.closest('a, button, input')) {
    open.has(id) ? open.delete(id) : open.add(id);
    refreshCard(id);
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
for (const id of Object.keys(FILTERS)) {
  $('#' + id).value = store.get('f-' + id) || '';
  $('#' + id).onchange = () => { store.set('f-' + id, $('#' + id).value); render(); };
}
document.addEventListener('toggle', e => { if (e.target.classList?.contains('rest')) restOpen = e.target.open; }, true);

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
function chatHTML(c) {
  const host = (rows[0]?.url || 'https://hh.ru/').split('/vacancy/')[0].replace(/\/$/, '');
  return `<div class="chat ${c.closed_at ? 'closed' : ''}">
    <div><span class="who">${esc(c.company)}</span> · ${esc(c.title)} <span class="badge k-${esc(c.kind)}">${esc(CHAT_KIND[c.kind] || c.kind)}</span>
      ${c.closed_at ? '<span class="badge">прочитано</span>' : ''}</div>
    <a class="btn small" href="${esc(host + '/chat/' + c.id)}" target="_blank" rel="noopener">Открыть чат</a>
    <div class="msg">${esc(c.message)}</div>
    <div class="why-chat">${esc(c.reason || '')}</div>
  </div>`;
}
function renderChats() {
  if (!chats.length) return empty('Чаты ещё не проверялись. Нажми «Проверить чаты»: система прочитает список и ничего не откроет.');
  const keep = chats.filter(c => ['invite', 'question', 'unknown'].includes(c.kind) && c.unread);
  const close = chats.filter(c => ['reject', 'auto'].includes(c.kind) && !c.closed_at);
  const closed = chats.filter(c => c.closed_at).slice(0, 50);
  const group = (title, list, none) => `<section class="group"><h3>${title} <span class="hint">${list.length}</span></h3>${list.length ? list.map(chatHTML).join('') : `<div class="hint">${none}</div>`}</section>`;
  return group('Ждут тебя — приглашения, вопросы, непонятное', keep, 'Новых нет') +
    group('Закрою — отказы и автоответы', close, 'Нечего закрывать') +
    group('Уже прочитано системой', closed, '—');
}
$('#chatsScan').onclick = () => api('/api/action', { action: 'chats' });
$('#chatsClose').onclick = () => {
  const n = chats.filter(c => ['reject', 'auto'].includes(c.kind) && !c.closed_at).length;
  if (!confirm(`Открыть отказы и автоответы${n ? ` (${n} по последней проверке)` : ''}, чтобы они стали прочитанными?\n` +
    'Список перед этим перечитается. Приглашения, вопросы и непонятное не трогаю.')) return;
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
      <td class="bar"><span style="width:${Math.round(s.count / max * 100)}%"></span></td>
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
