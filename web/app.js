// Дашборд HH AutoApply v2 — без сборки, чистый JS
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const api = async (path, body) => {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const d = await r.json();
  if (r.status === 404 && path.startsWith('/api/')) {
    // Страница уже новая (файлы берутся с диска), а запущенный сервер — старый и такой команды не знает
    alert('Дашборд обновился, а сервер запущен старый.\nЗакрой чёрное окно start.bat и запусти start.bat заново.');
    throw new Error(d.error);
  }
  if (!r.ok) { alert(d.error || 'Ошибка'); throw new Error(d.error); }
  return d;
};

const TABS = {
  pick: ['new', 'shortlist'],
  short: ['ready', 'needs_answers', 'failed'],
  done: ['applied', 'responded_before'],
  hidden: ['hidden'],
};
const STATUS_RU = { new: 'новая', shortlist: 'новая', ready: 'готова к отклику', needs_answers: 'нужны ответы',
  failed: 'ошибка', applied: '✓ откликнулись', responded_before: '✓ откликались раньше', hidden: 'скрыта' };
// После отклика вакансия уходит во вкладку «Откликнулись» и показывается приглушённой (серой)
const isDone = r => r.status === 'applied' || r.status === 'responded_before';
const TASK_RU = { collect: 'сбор', open_browser: 'открываю браузер', apply: 'отклики', prepare: 'анкеты', chats: 'чаты', check_responded: 'проверка откликов', letter_after: 'досылка писем' };

let tab = 'pick', rows = [], selected = new Set(), open = new Set(), details = {}, logAfter = 0;

// ---------------- загрузка ----------------
async function loadRows() {
  rows = await api('/api/vacancies');
  rows.sort((a, b) => (b.collected_at || 0) - (a.collected_at || 0)); // свежесобранные сверху
  render();
}

async function poll() {
  try {
    const s = await api('/api/state?after=' + logAfter);
    const busy = s.task ? `<b>${esc(TASK_RU[s.task] || s.task)}</b>` : 'свободен';
    // Узкая красная строка с тем, что происходит; при капче её заменяет большой баннер
    $('#busy').classList.toggle('idle', !s.task);
    $('#busyText').textContent = !s.task ? 'свободен'
      : s.captcha ? '⛔ пауза: капча — пройди её в браузере'
      : (s.progress || `${TASK_RU[s.task] || s.task}…`);
    $('#status').innerHTML = `${busy} · браузер: ${s.browser_open ? 'открыт' : 'закрыт'} · отправлено сегодня: <b>${s.applied_today}</b>`;
    $('#confirm').hidden = !s.waiting_confirm;
    if (s.confirm_hint) $('#confirmText').textContent = s.confirm_hint;
    $('#captcha').hidden = !s.captcha;
    document.title = s.captcha ? '⛔ КАПЧА — hh AutoApply' : 'hh AutoApply';
    // Режим из profile.toml — только если ты его ещё не выбирал (выбранный запоминается в этом браузере)
    if (!$('#applyMode').dataset.touched && !savedMode() && s.apply_mode) showMode(s.apply_mode);
    if (s.log.length) {
      // Новое — сверху. Если ты прокрутил журнал вниз и читаешь старое, видимое место не сдвигается
      const box = $('#log');
      const atTop = box.scrollTop < 20;
      const h0 = box.scrollHeight;
      for (const l of s.log) {  // приходят по возрастанию — каждое следующее встаёт выше предыдущего
        logAfter = l.id;
        const t = new Date(l.ts * 1000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
        box.insertAdjacentHTML('afterbegin', `<div class="l-${l.level}"><time>${t}</time>${esc(l.msg)}</div>`);
      }
      if (atTop) box.scrollTop = 0;
      else box.scrollTop += box.scrollHeight - h0;
    }
    const wasBusy = poll.busy;
    poll.busy = !!s.task;
    // Пока идёт работа — обновляем список раз в 5 сек, и сразу по окончании
    if ((poll.busy && Date.now() - (poll.last || 0) > 5000) || (wasBusy && !poll.busy)) {
      poll.last = Date.now();
      loadRows();
      loadChats();
      loadAI();
    }
  } catch (e) { /* сервер перезапускается */ }
  setTimeout(poll, 1500);
}

// ---------------- рендер ----------------
function visibleRows() {
  const q = $('#q').value.trim().toLowerCase();
  const onlyQ = $('#onlyQ').checked;
  const onlyMail = $('#onlyMail').checked;
  return rows.filter(r => (TABS[tab] || []).includes(r.status))
    .filter(r => !onlyQ || r.q_count || r.has_tests)
    .filter(r => !onlyMail || r.letter_hint)
    .filter(r => !q || [r.title, r.company, ...(r.skills || [])].join(' ').toLowerCase().includes(q))
    // «Отклики»: по оценке нейронки/агента (ранжирование под резюме), затем по итоговому баллу
    .sort((a, b) => tab === 'short' ? ((b.llm_score ?? -1) - (a.llm_score ?? -1)) || ((b.final_score ?? 0) - (a.final_score ?? 0)) : 0);
}

function render() {
  for (const t of Object.keys(TABS)) $('#c-' + t).textContent = rows.filter(r => TABS[t].includes(r.status)).length || '';
  const isChats = tab === 'chats', isAI = tab === 'ai';
  $('#chatbar').hidden = !isChats;
  $('#aibar').hidden = !isAI;
  document.querySelector('.filters').hidden = isChats || isAI;
  $('#selbar').hidden = isChats || isAI;
  if (isChats) return renderChats();
  if (isAI) return renderAI();
  const list = visibleRows();
  selected = new Set([...selected].filter(id => list.some(r => r.id === id)));
  updateSel(list.length);
  if (!list.length) {
    $('#list').innerHTML = `<div class="empty">${tab === 'pick' ? 'Пусто. Шаг 1: «Браузер / вход», войди в hh. Шаг 2: вставь ссылку поиска и нажми «Собрать».' : 'Пусто'}</div>`;
    return;
  }
  // Полная перерисовка (обновление списка во время сбора и т.п.) — экран не должен сползать:
  //  - начало списка на экране (ты вверху) — прокрутку не трогаем: новые вакансии просто появляются сверху;
  //  - ты прокрутил вниз и читаешь — держим на месте карточку, которая была первой под шапкой.
  const y0 = window.scrollY;
  const headerBottom = document.querySelector('.top').getBoundingClientRect().bottom;
  const listTopVisible = $('#list').getBoundingClientRect().top >= headerBottom - 1;
  const anchor = listTopVisible ? null
    : [...document.querySelectorAll('#list .vac')].find(el => el.getBoundingClientRect().bottom > headerBottom);
  const anchorId = anchor?.dataset.id, anchorTop = anchor?.getBoundingClientRect().top;
  $('#list').innerHTML = list.map(rowHTML).join('');
  const same = anchorId && document.querySelector(`#list .vac[data-id="${CSS.escape(anchorId)}"]`);
  if (same) window.scrollBy(0, same.getBoundingClientRect().top - anchorTop);
  else window.scrollTo(0, y0);
}

function rowHTML(r) {
  const sub = [r.company, r.salary_text || 'ЗП не указана', r.experience, r.work_format, r.area].filter(Boolean).map(esc).join(' · ');
  const st = tab !== 'pick' && !(tab === 'ai' && ['new', 'shortlist'].includes(r.status))
    ? `<span class="badge ${esc(r.status)}">${esc(STATUS_RU[r.status] || r.status)}</span>` : '';
  // ❗ — у работодателя есть вопросы перед откликом
  const q = r.q_count ? `<span class="badge q" title="Перед откликом надо ответить на вопросы">❗ анкета: ${r.q_count} вопр.</span>`
    : (r.has_tests ? '<span class="badge q pending" title="Анкета есть, но заранее собрать не удалось: соберётся при отклике">❗ анкета</span>' : '');
  // ✉ — работодатель требует что-то конкретное в сопроводительном письме (кодовое слово, первую строку…)
  const mail = r.letter_hint ? `<span class="badge mail" title="${esc(r.letter_hint)}">✉ требование к письму</span>` : '';
  const note = [r.llm_summary, r.apply_note].filter(Boolean).map(esc).join(' · ');
  const when = r.collected_at ? new Date(r.collected_at * 1000).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
  return `<div class="vac ${selected.has(r.id) ? 'sel' : ''} ${isDone(r) ? 'done' : ''} ${tab === 'ai' && aiPick(r.id)?.struck ? 'struck' : ''}" data-id="${esc(r.id)}">
    <div class="vac-head">
      <input type="checkbox" class="pick" ${selected.has(r.id) ? 'checked' : ''}>
      <div><div class="vac-title">${esc(r.title)} ${q}${mail}${st}</div><div class="vac-sub">${sub}</div>${note ? `<div class="vac-sub">${note}</div>` : ''}${tab === 'ai' ? aiExtraHTML(r.id) : ''}</div>
      <div class="vac-side">${esc(when)}${tab === 'ai' ? aiStrikeBtnHTML(r.id) : ''}</div>
    </div>
    ${open.has(r.id) ? `<div class="vac-body">${detailHTML(r)}</div>` : ''}
  </div>`;
}

function detailHTML(r) {
  const d = details[r.id];
  let html = `<div class="row"><a href="${esc(r.url)}" target="_blank" rel="noopener"><button>Открыть на hh</button></a></div>`;
  if (r.letter_hint) {
    html += `<div class="mailbox"><h4>✉ Требование к сопроводительному письму</h4><div>${esc(r.letter_hint)}</div>
      <div class="hint">${r.letter && r.letter !== '' ? 'Письмо под это требование есть — смотри во вкладке «Отклики».' : 'Нейронка напишет письмо под это требование, когда обработает выгрузку.'}</div></div>`;
  }
  if (!d) { loadDetail(r.id); return html + '<div class="hint">загружаю…</div>'; }
  if (d.skills?.length) html += `<h4>Ключевые навыки</h4><div class="chips">${d.skills.map(s => `<span class="chip">${esc(s)}</span>`).join('')}</div>`;
  if (d.requirements?.length) html += `<h4>Требования</h4><ul class="pc">${d.requirements.slice(0, 15).map(x => `<li>${esc(x)}</li>`).join('')}</ul>`;
  if (d.questions?.length || tab === 'short') html += qaHTML(d);
  if (d.description) html += `<h4>Описание</h4><div class="desc">${esc(d.description)}</div>`;
  return html;
}

async function loadDetail(id) {
  details[id] = await api('/api/vacancy/' + id);
  updateCard(id);
}

// Перерисовать одну карточку, не трогая остальные; её заголовок остаётся на том же месте экрана
function updateCard(id) {
  const el = document.querySelector(`#list .vac[data-id="${CSS.escape(id)}"]`);
  const r = rows.find(x => x.id === id);
  if (!el || !r) return;
  const top = el.getBoundingClientRect().top;
  el.outerHTML = rowHTML(r);
  const now = document.querySelector(`#list .vac[data-id="${CSS.escape(id)}"]`);
  if (now) window.scrollBy(0, now.getBoundingClientRect().top - top);
}

// ---------------- анкета ----------------
function qaHTML(d) {
  const qs = d.questions || [];
  let html = `<h4>Анкета (${qs.length ? qs.length + ' вопр.' : d.has_tests ? 'соберётся при отклике' : 'вопросов нет'})</h4>`;
  html += qs.map((q, i) => {
    const a = q.answer;
    const src = q.answer_source ? `<span class="src">${esc(q.answer_source)}</span>` : '';
    let input;
    if (q.type === 'radio' || q.type === 'checkbox') {
      const custom = q.customOptions || [];
      const chosen = Array.isArray(a) ? a.map(x => typeof x === 'object' ? x.option : x) : [typeof a === 'object' && a ? a.option : a];
      const ctext = (Array.isArray(a) ? a : [a]).find(x => x && typeof x === 'object')?.text || '';
      input = (q.options || []).map(o => `<label><input type="${q.type}" name="q${d.id}_${i}" value="${esc(o)}" ${chosen.includes(o) ? 'checked' : ''}> ${esc(o)}</label>`).join('');
      if (custom.length) input += `<input type="text" data-custom placeholder="Текст для «${esc(custom[0])}»" value="${esc(ctext)}">`;
    } else {
      input = `<textarea rows="2">${esc(typeof a === 'string' ? a : '')}</textarea>`;
    }
    return `<div class="qa" data-i="${i}"><div class="qt">${i + 1}. ${esc(q.question)}${src}</div>${input}</div>`;
  }).join('');
  if (tab === 'short') {
    const own = !!(d.letter && d.letter.trim());
    html += `<h4>Сопроводительное письмо ${own ? '<span class="src">своё для этой вакансии</span>' : '<span class="src">общее (кнопка «✉ Сопроводительное письмо»)</span>'}</h4>
      <textarea class="letter" rows="8">${esc(own ? d.letter : letterTemplate)}</textarea>
      <div class="row"><button data-one="save_qa" class="primary">Сохранить</button>
        ${own ? '<button data-one="reset_letter">Вернуть общее письмо</button>' : ''}
        <span class="hint">Поменяешь текст здесь — у этой вакансии будет своё письмо.</span></div>`;
  }
  return html;
}

function readQA(card, d) {
  const qs = structuredClone(d.questions || []);
  card.querySelectorAll('.qa').forEach(box => {
    const q = qs[+box.dataset.i];
    let ans;
    if (q.type === 'radio' || q.type === 'checkbox') {
      const picked = [...box.querySelectorAll('input[type=radio]:checked, input[type=checkbox]:checked')].map(x => x.value);
      const ctext = box.querySelector('[data-custom]')?.value.trim();
      const wrap = o => (q.customOptions || []).includes(o) ? { option: o, text: ctext || '' } : o;
      ans = q.type === 'radio' ? (picked[0] ? wrap(picked[0]) : '') : picked.map(wrap);
    } else ans = box.querySelector('textarea').value.trim();
    if (JSON.stringify(ans) !== JSON.stringify(q.answer)) { q.answer = ans; q.answer_source = 'ты'; }
  });
  return { questions: qs, letter: card.querySelector('.letter')?.value };
}

// ---------------- выделение ----------------
function updateSel(total) {
  const n = selected.size;
  $('#selCount').textContent = n ? `Выбрано: ${n} из ${total}` : `Вакансий: ${total}`;
  $('#deleteSel').disabled = $('#exportSel').disabled = $('#applySel').disabled = !n;
  $('#applyBox').hidden = !['pick', 'short'].includes(tab);
  $('#letterAfterBtn').hidden = tab !== 'done';
  $('#clearList').hidden = tab === 'done';
}

// ⚡ Простая вакансия: нет анкеты и нет требований к письму — можно откликнуться сразу, без нейронки
const isSimple = r => !r.q_count && !r.has_tests && !r.letter_hint;

$('#selectAll').onclick = () => { visibleRows().forEach(r => selected.add(r.id)); render(); };
$('#selectSimple').onclick = () => {
  selected.clear();
  const simple = visibleRows().filter(isSimple);
  simple.forEach(r => selected.add(r.id));
  render();
  if (!simple.length) alert('Простых вакансий (без ❗ анкеты и без ✉ требования к письму) в списке нет');
};
$('#selectNone').onclick = () => { selected.clear(); render(); };

// 🧹 Очистить список: всё, что видно на вкладке сейчас (поиск и фильтры учитываются)
$('#clearList').onclick = async () => {
  const ids = visibleRows().map(r => r.id);
  if (!ids.length) return alert('Список пуст');
  if (!confirm(`Очистить список: удалить ${ids.length} вакансий с этой вкладки?

Отправленные отклики не удаляются.`)) return;
  const r = await api('/api/delete', { ids });
  selected.clear();
  ids.forEach(id => { open.delete(id); delete details[id]; });
  if (r.kept) alert(`Удалено: ${r.deleted}. Оставлено ${r.kept} с отправленным откликом.`);
  loadRows();
};

$('#deleteSel').onclick = async () => {
  const ids = [...selected];
  if (!confirm(`Удалить из списка ${ids.length} вакансий?`)) return;
  const r = await api('/api/delete', { ids });
  selected.clear();
  ids.forEach(id => { open.delete(id); delete details[id]; });
  if (r.kept) alert(`Удалено: ${r.deleted}. Не удалено ${r.kept}: на них уже отправлен отклик, они нужны, чтобы не откликнуться повторно.`);
  loadRows();
};

$('#exportSel').onclick = () => doExport([...selected]);

// ✉ Дослать письмо: выделенные — или все отправленные без письма
$('#letterAfterBtn').onclick = () => {
  const noLetter = rows.filter(r => r.status === 'applied' && /без письма|письмо не/.test(r.apply_note || ''));
  const ids = selected.size ? [...selected] : noLetter.map(r => r.id);
  if (!ids.length) return alert('Нет откликов без письма. Можно выделить нужные вручную');
  if (!confirm(`Дослать письмо к ${ids.length} откликам${selected.size ? ' (выделенные)' : ' (все, что ушли без письма)'}?\n\n` +
    'Система откроет каждую вакансию в браузере и вставит письмо, а «Отправить» под письмом нажимаешь ты.')) return;
  api('/api/action', { action: 'letter_after', ids });
};


$('#applySel').onclick = () => applyIds([...selected]);

// Отклик на список вакансий (из выделения или из группы AI Help)
function applyIds(idList) {
  const mode = $('#applyMode').value;
  // Откликаемся на простые и на подготовленные («готова к отклику»); с анкетой/требованием без подготовки — пропускаем
  const chosen = idList.map(id => rows.find(r => r.id === id)).filter(r => r && !isDone(r));
  const ids = chosen.filter(r => isSimple(r) || r.status === 'ready').map(r => r.id);
  const skipped = chosen.length - ids.length;
  if (!ids.length) return alert('Среди выбранных нет вакансий, на которые можно откликнуться сразу.\n' +
    'С ❗ анкетой или ✉ требованием к письму — сначала через нейронку (шаги 3–4), потом из вкладки «Отклики».');
  const msg = [`Откликнуться на ${ids.length} вакансий с общим письмом` + (mode === 'auto' ? ' — АВТОМАТИЧЕСКИ' : mode === 'dry' ? ' (тест, без отправки)' : ' (кнопку на hh жмёшь сам)') + '?'];
  if (skipped) msg.push(`Пропущу ${skipped}: у них ❗ анкета или ✉ требование к письму, а ответы ещё не подготовлены.`);
  if (!confirm(msg.join('\n\n'))) return;
  api('/api/action', { action: 'apply', ids, mode });
}

// ---------------- ✉ общее сопроводительное письмо ----------------
let letterTemplate = '';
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
  $('#letterInfo').textContent = 'Сохранено ✓';
  details = {};
};

// ---------------- клики по списку ----------------
document.addEventListener('click', async e => {
  const t = e.target;
  if (t.dataset.act) return api('/api/action', { action: t.dataset.act });
  if (t.dataset.tab) {
    tab = t.dataset.tab; selected.clear();
    document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b === t));
    return render();
  }
  const card = t.closest('.vac');
  if (!card) return;
  const id = card.dataset.id;
  if (t.classList.contains('pick')) {
    t.checked ? selected.add(id) : selected.delete(id);
    card.classList.toggle('sel', t.checked);
    return updateSel(visibleRows().length);
  }
  if (t.dataset.one === 'save_qa') {
    await api('/api/vacancy/' + id, readQA(card, details[id]));
    delete details[id];
    return loadRows();
  }
  if (t.dataset.one === 'reset_letter') {
    await api('/api/vacancy/' + id, { letter: '' }); // пусто = общее письмо
    delete details[id];
    return loadRows();
  }
  if (t.closest('.vac-head') && !t.closest('a') && !t.closest('[data-ai-strike]')) {
    open.has(id) ? open.delete(id) : open.add(id);
    updateCard(id); // только эта карточка — список и экран на месте
  }
});

$('#skipConfirm').onclick = () => api('/api/action', { action: 'skip_confirm' });
// Режим отклика: запоминается и сразу применяется — в том числе к уже идущим откликам
// Два одинаковых переключателя: в «Вакансиях»/«Откликах» и во вкладке AI Help — всегда показывают одно и то же
function savedMode() { try { return localStorage.getItem('applyMode'); } catch (e) { return null; } }
function showMode(v) { $('#applyMode').value = $('#aiApplyMode').value = v; }
if (savedMode()) showMode(savedMode());
const onModeChange = e => {
  $('#applyMode').dataset.touched = '1';
  showMode(e.target.value);
  try { localStorage.setItem('applyMode', e.target.value); } catch (err) {}
  api('/api/action', { action: 'set_mode', mode: e.target.value });
};
$('#applyMode').onchange = onModeChange;
$('#aiApplyMode').onchange = onModeChange;
$('#q').oninput = render;
$('#onlyQ').onchange = render;
$('#onlyMail').onchange = render;

// ---------------- шаг 2: сбор по ссылке ----------------
const store = { get: k => { try { return localStorage.getItem(k); } catch (e) { return null; } },
                set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} } };
$('#searchUrl').value = store.get('searchUrl') || '';
$('#pages').value = store.get('pages') || 10;
$('#collectBtn').onclick = () => {
  const url = $('#searchUrl').value.trim();
  if (!/^https:\/\/([\w-]+\.)*hh\.ru\/search\/vacancy/.test(url)) return alert('Вставь ссылку поиска вида https://hh.ru/search/vacancy?...');
  store.set('searchUrl', url); store.set('pages', $('#pages').value);
  api('/api/action', { action: 'collect', url, pages: +$('#pages').value });
};

// ---------------- шаг 3: скачать (pipeline_*.json по 50, как в hh-vacinfo) ----------------
async function downloadExports(files) {
  for (const f of files) {
    const a = document.createElement('a');
    a.href = '/exports/' + encodeURIComponent(f.name);
    a.download = f.name;
    document.body.appendChild(a); a.click(); a.remove();
    await new Promise(r => setTimeout(r, 700)); // браузер не любит пачку скачиваний одновременно
  }
}
async function doExport(ids) {
  if (!ids.length) return alert('Нечего скачивать: в списке пусто');
  const { files } = await api('/api/export', { ids });
  await downloadExports(files);
  const total = files.reduce((s, f) => s + f.count, 0);
  store.set('procExpected', total);
  const withQ = ids.filter(id => { const r = rows.find(x => x.id === id); return r && (r.q_count || r.has_tests); }).length;
  $('#exportInfo').innerHTML = `<p>В выгрузке вакансий: <b>${total}</b>, из них с ❗ анкетой: <b>${withQ}</b>. Файлов: <b>${files.length}</b>.</p>` +
    files.map(f => `<div><a href="/exports/${encodeURIComponent(f.name)}" download>${esc(f.name)}</a> — <b>${f.count}</b> вакансий</div>`).join('') +
    `<p class="warn">⚠ Проверь сводку нейронки: «Во входе» должно быть столько же вакансий, сколько в файле. ` +
    `Меньше — файл обрезан, часть вакансий потеряна: отправь её заново отдельным чатом.</p>`;
  $('#exported').showModal();
}
// Кнопка шага 3: выделенные, а если ничего не выделено — все вакансии в текущем списке
$('#exportBtn').onclick = () => doExport(selected.size ? [...selected] : visibleRows().map(r => r.id));
const copyProc = async () => { const { prompt } = await api('/api/prompt'); await navigator.clipboard.writeText(prompt); alert('Промпт скопирован: вставь его в чат вместе с файлом'); };
$('#copyProcPrompt').onclick = copyProc;
$('#copyProcPrompt2').onclick = copyProc;

// ---------------- шаг 4: загрузить ответ нейронки ----------------
$('#importFile').onchange = async e => {
  let imported = 0;
  const sum = { vacancies: 0, apply: 0, maybe: 0, skip: 0, answers: 0, ready: 0, needs_answers: 0, unknown_ids: 0 };
  let results = false;
  for (const f of e.target.files) {
    const r = await api('/api/import', { text: await f.text() });
    if (r.result) { results = true; for (const k in sum) sum[k] += r.result[k] || 0; } else imported += r.imported;
  }
  e.target.value = '';
  const expected = +store.get('procExpected') || 0;
  const lost = results && expected && sum.vacancies < expected
    ? `⚠ В выгрузке было ${expected}, в ответе ${sum.vacancies}: ${expected - sum.vacancies} не обработано (обрезанный файл или не все части). ` +
      'Необработанные остались во «Вакансиях» — выгрузи их заново.'
    : '';
  alert(results
    ? [`Ответ нейронки загружен.`,
       `Вакансий: ${sum.vacancies}${expected ? ` из ${expected} выгруженных` : ''} (apply ${sum.apply}, maybe ${sum.maybe}, skip ${sum.skip})`,
       lost,
       `Ответов на вопросы: ${sum.answers}`,
       `Готовы к отклику: ${sum.ready}, нужны ответы: ${sum.needs_answers}`,
       sum.unknown_ids ? `Отброшено чужих/выдуманных id: ${sum.unknown_ids}` : '',
       '', 'Дальше: вкладка «Отклики» → «Выбрать все» → «Откликнуться».'].join('\n')
    : `Импортировано вакансий: ${imported}`);
  if (results) { tab = 'short'; document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === 'short')); }
  details = {};
  loadRows();
};

// ---------------- 💬 чаты ----------------
let chats = [];
const CHAT_KIND = { invite: 'приглашение', question: 'вопрос', unknown: 'непонятно', reject: 'отказ', auto: 'автоответ', own: 'твоё сообщение' };
async function loadChats() {
  chats = await api('/api/chats');
  const waiting = chats.filter(c => c.unread && ['invite', 'question', 'unknown'].includes(c.kind)).length;
  $('#c-chats').textContent = waiting || '';
  if (tab === 'chats') renderChats();
}
function chatHTML(c) {
  const host = (rows[0]?.url || 'https://hh.ru/').split('/vacancy/')[0].replace(/\/$/, '');
  return `<div class="chat ${c.closed_at ? 'closed' : ''}">
    <div><span class="who">${esc(c.company)}</span> · ${esc(c.title)} <span class="badge k-${esc(c.kind)}">${esc(CHAT_KIND[c.kind] || c.kind)}</span>
      ${c.closed_at ? '<span class="badge">прочитано</span>' : ''}</div>
    <a href="${esc(host + '/chat/' + c.id)}" target="_blank" rel="noopener"><button>Открыть чат</button></a>
    <div class="msg">${esc(c.message)}</div>
    <div class="why">${esc(c.reason || '')}</div>
  </div>`;
}
function renderChats() {
  const keep = chats.filter(c => ['invite', 'question', 'unknown'].includes(c.kind) && c.unread);
  const close = chats.filter(c => ['reject', 'auto'].includes(c.kind) && !c.closed_at);
  const closed = chats.filter(c => c.closed_at).slice(0, 50);
  const group = (title, list, empty) => `<div class="chatgroup"><h4>${title} (${list.length})</h4>${list.length ? list.map(chatHTML).join('') : `<div class="hint">${empty}</div>`}</div>`;
  $('#list').innerHTML = !chats.length
    ? '<div class="empty">Чаты ещё не проверялись. Нажми «🔍 Проверить чаты»: система прочитает список и ничего не откроет.</div>'
    : group('📩 Ждут тебя — приглашения, вопросы, непонятное', keep, 'Новых нет') +
      group('✓ Закрою — отказы и автоответы', close, 'Нечего закрывать') +
      group('Уже прочитано системой', closed, '—');
}
$('#chatsScan').onclick = () => api('/api/action', { action: 'chats' });
$('#chatsClose').onclick = () => {
  const n = chats.filter(c => ['reject', 'auto'].includes(c.kind) && !c.closed_at).length;
  if (!confirm(`Открыть отказы и автоответы${n ? ` (${n} по последней проверке)` : ''}, чтобы они стали прочитанными?\n` +
    'Список перед этим перечитается. Приглашения, вопросы и непонятное не трогаю.')) return;
  api('/api/action', { action: 'chats', close: true });
};
loadChats();

// ---------------- ✨ AI Help: подборка ИИ-агента по резюме ----------------
let aiPicks = null;
const AI_GROUPS = [
  ['top', '🎯 Идеально подходят', 0, 'стек, уровень и задачи совпадают с резюме'],
  ['medium', '👍 Подходят средне', 0, '1–2 расхождения'],
  ['stretch', '🚀 Мало подходят, но похожи на мою специфику', 0, 'требования завышены или условия хуже, но откликнуться можно'],
];
async function loadAI() {
  aiPicks = await api('/api/agent/picks');
  const n = AI_GROUPS.reduce((s, [g]) => s + ((aiPicks && aiPicks[g]) || []).length, 0);
  $('#c-ai').textContent = n || '';
  if (tab === 'ai') renderAI();
}
function aiCardHTML(it, i) {
  const v = it.vacancy, r = rows.find(x => x.id === it.id) || {};
  const sub = [v.company, v.salary, v.experience, v.format, v.city].filter(Boolean).map(esc).join(' · ');
  const q = (r.q_count || v.has_questions) ? '<span class="badge q">❗ анкета</span>' : '';
  // ✉ — кликабельный: раскрывает текст требования прямо в карточке
  const mail = v.letter_requirement
    ? `<button type="button" class="badge mail ai-mail-toggle" data-ai-mail="${esc(it.id)}" aria-expanded="${aiMailOpen.has(it.id)}"
        title="Показать требование работодателя к письму">✉ требование к письму ${aiMailOpen.has(it.id) ? '▴' : '▾'}</button>` : '';
  const done = isDone(r) ? '<span class="badge applied">✓ откликнулись</span>' : '';
  const own = r.letter && r.letter.trim();
  const mailBox = v.letter_requirement && aiMailOpen.has(it.id) ? `<div class="mailbox">
      <h4>✉ Требование к сопроводительному письму</h4><div>${esc(v.letter_requirement)}</div>
      <div class="hint">${own ? 'Письмо под это требование есть — смотри во вкладке «Отклики».'
        : 'Письма под требование пока нет: «⇩ Для нейронки» → нейронка напишет его, затем «⇧ Загрузить ответ». Или напиши сам во вкладке «Отклики».'}</div>
    </div>` : '';
  return `<div class="aicard ${isDone(r) ? 'done' : ''}">
    <div class="ai-n">${i + 1}</div>
    <div><div class="vac-title"><a href="${esc(v.url)}" target="_blank" rel="noopener">${esc(v.title)}</a> ${q}${mail}${done}</div>
      <div class="vac-sub">${sub}</div>
      ${it.why ? `<div class="ai-why">✓ ${esc(it.why)}</div>` : ''}
      ${it.risks ? `<div class="ai-risk">⚠ ${esc(it.risks)}</div>` : ''}
      ${mailBox}</div>
  </div>`;
}
// Строка вакансии AI Help = строка основной вкладки (клик раскрывает подробности) + «почему подходит / риски»
function aiRowHTML(it, i) {
  const r = rows.find(x => x.id === it.id);
  return r ? rowHTML(r) : aiCardHTML(it, i);  // нет в списке (удалили) — короткая карточка
}
// Вакансия в подборке (с пометкой struck) — для зачёркивания и кнопки «вычеркнуть / вернуть»
function aiPick(id) {
  for (const [g] of AI_GROUPS) {
    const it = ((aiPicks && aiPicks[g]) || []).find(x => x.id === id);
    if (it) return it;
  }
  return null;
}
const aiActive = g => ((aiPicks && aiPicks[g]) || []).filter(it => !it.struck);  // без вычеркнутых
function aiStrikeBtnHTML(id) {
  const struck = aiPick(id)?.struck;
  return `<br><button type="button" class="ai-strike" data-ai-strike="${esc(id)}" data-struck="${struck ? 1 : 0}"
    title="${struck ? 'Вернуть в подборку — снова попадёт в экспорт' : 'Вычеркнуть — останется на месте, но не попадёт в экспорт; можно вернуть'}">${struck ? '↺ вернуть' : '✕ вычеркнуть'}</button>`
    + (struck ? '<div class="ai-struck-note">не попадёт в экспорт</div>' : '');
}
function aiExtraHTML(id) {
  for (const [g] of AI_GROUPS) {
    const i = ((aiPicks && aiPicks[g]) || []).findIndex(x => x.id === id);
    if (i < 0) continue;
    const it = aiPicks[g][i];
    return `<div class="ai-why"><b class="ai-rank">#${i + 1}</b> ✓ ${esc(it.why || '')}</div>` + (it.risks ? `<div class="ai-risk">⚠ ${esc(it.risks)}</div>` : '');
  }
  return '';
}
function renderAI() {
  const p = aiPicks;
  if (!p || p.error || !AI_GROUPS.some(([g]) => (p[g] || []).length)) {
    $('#list').innerHTML = `<div class="empty">${p && p.error ? esc(p.error) + '<br><br>' : ''}Подборки пока нет.<br><br>
      Как получить: «📋 Задание для агента» — вставь его локальному ИИ-агенту с доступом к папке приложения
      (например, Claude Code): он прочитает резюме и вакансии и запишет подборку сам.</div>`;
    return;
  }
  let html = p.summary ? `<div class="ai-summary"><b>Вывод агента</b>${p.by ? ` <span class="hint">· ${esc(p.by)} · ${esc(p.generated_at || '')}</span>` : ''}<p>${esc(p.summary)}</p></div>` : '';
  for (const [g, title, n, hint] of AI_GROUPS) {
    const items = p[g] || [];
    html += `<section class="aigroup" data-group="${g}">
      <div class="aigroup-head"><h3>${title} <span class="hint">${items.length}${n ? ` из ${n}` : ''}${items.length - aiActive(g).length ? ` · вычеркнуто ${items.length - aiActive(g).length}` : ''} · ${hint}</span></h3>
        <div class="row" style="margin:0">
          <button data-ai-export="${g}" title="Скачать группу для нейронки — ответить на анкеты и требования к письму">⇩ Для нейронки</button>
          <button data-ai-apply="${g}" class="primary" title="Откликнуться на простые и подготовленные вакансии группы">Откликнуться</button>
        </div></div>
      ${items.map(aiRowHTML).join('') || '<div class="hint">пусто</div>'}
    </section>`;
  }
  $('#list').innerHTML = html;
}
const aiMailOpen = new Set();
document.addEventListener('click', async e => {
  const st = e.target.closest('[data-ai-strike]');
  if (st) {  // вычеркнуть / вернуть: строка остаётся на месте, экран не прыгает
    const id = st.dataset.aiStrike, struck = st.dataset.struck !== '1';
    const it = aiPick(id);
    if (it) { if (struck) it.struck = true; else delete it.struck; }  // сразу на экране, сервер — следом
    const card = st.closest('.vac'), top = card ? card.getBoundingClientRect().top : 0;
    renderAI();
    const again = document.querySelector(`.aigroup .vac[data-id="${CSS.escape(id)}"]`);
    if (again) window.scrollBy(0, again.getBoundingClientRect().top - top);
    api('/api/agent/picks/strike', { id, struck });
    return;
  }
  const m = e.target.closest('[data-ai-mail]');
  if (m) {  // раскрыть / свернуть требование к письму, экран не прыгает
    const id = m.dataset.aiMail, top = m.getBoundingClientRect().top;
    aiMailOpen.has(id) ? aiMailOpen.delete(id) : aiMailOpen.add(id);
    renderAI();
    const again = document.querySelector(`[data-ai-mail="${CSS.escape(id)}"]`);
    if (again) window.scrollBy(0, again.getBoundingClientRect().top - top);
    return;
  }
  const g = e.target.dataset.aiApply || e.target.dataset.aiExport;
  if (!g || !aiPicks) return;
  const ids = aiActive(g).map(it => it.id);  // вычеркнутые не трогаем
  if (!ids.length) return alert('В группе не осталось невычеркнутых вакансий');
  if (e.target.dataset.aiApply) applyIds(ids); else doExport(ids);
});
// ⇩ Экспорт подборки файлом (Markdown: читается глазами, открывается в любом редакторе, удобно переслать)
$('#aiClear').onclick = async () => {
  if (!confirm('Очистить подборку AI Help? Вакансии останутся в основном списке, исчезнет только подборка.')) return;
  await api('/api/agent/picks', { top: [], medium: [], stretch: [], summary: '', by: 'очищено' });
  loadAI();
};

$('#aiExportList').onclick = () => {
  const p = aiPicks;
  if (!p || !AI_GROUPS.some(([g]) => aiActive(g).length)) return alert('В подборке нечего выгружать: всё вычеркнуто или подборки нет');
  const date = new Date().toLocaleDateString('ru-RU');
  const out = [`# Подборка вакансий — ${date}`, ''];
  if (p.summary) out.push(`> ${p.summary}`, '', p.by ? `_Составил: ${p.by}${p.generated_at ? ', ' + p.generated_at : ''}_` : '', '');
  for (const [g, title, n, hint] of AI_GROUPS) {
    const items = aiActive(g);  // вычеркнутые не выгружаем
    if (!items.length) continue;
    out.push(`## ${title} (${items.length})`, `_${hint}_`, '');
    items.forEach((it, i) => {
      const r = rows.find(x => x.id === it.id) || {}, v = it.vacancy || {};
      const flags = [(r.q_count || v.has_questions) && '❗ анкета', (r.letter_hint || v.letter_requirement) && '✉ требование к письму',
        isDone(r) && '✓ откликнулись'].filter(Boolean).join(', ');
      out.push(`${i + 1}. **[${r.title || v.title}](${r.url || v.url})** — ${r.company || v.company}` + (flags ? ` · ${flags}` : ''));
      out.push(`   - ${[r.salary_text || v.salary || 'ЗП не указана', r.experience || v.experience, r.work_format || v.format, r.area || v.city].filter(Boolean).join(' · ')}`);
      if (it.why) out.push(`   - ✓ ${it.why}`);
      if (it.risks) out.push(`   - ⚠ ${it.risks}`);
    });
    out.push('');
  }
  const blob = new Blob([out.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `podborka_${new Date().toISOString().slice(0, 10)}.md`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

$('#aiExport').onclick = async () => {
  const d = await api('/api/agent/vacancies');
  alert(`Данные для агента обновлены: ${d.count} вакансий → v2\\data\\agent\\vacancies.json`);
};
$('#aiCopy').onclick = () => copyText(
  'Открой папку C:\\hh-autoapply\\v2, прочитай AGENT.md и выполни задание: оцени вакансии из data/agent/vacancies.json ' +
  'по моему резюме (config/resumes) и запиши подборку top 5 / medium 10 / stretch 20 в data/agent/picks.json.',
  'задание для агента');
loadAI();

// ---------------- 📊 навыки: что чаще требуют в собранных вакансиях ----------------
let skillStats = [];
function skillScope() {
  // Выделено 2+ — по ним; иначе по всей собранной базе (все вкладки: новые, скрытые, отклики), с учётом поиска.
  // Раньше считалось только по текущей вкладке — после сортировки там остаётся пара вакансий, и статистика пустая.
  if (selected.size > 1) return rows.filter(r => selected.has(r.id));
  const q = $('#q').value.trim().toLowerCase();
  return rows.filter(r => !q || [r.title, r.company, ...(r.skills || [])].join(' ').toLowerCase().includes(q));
}
function computeSkills(vacs) {
  const map = new Map(); // нормализованное имя -> {name, count}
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
function renderSkills() {
  const f = $('#skillsFilter').value.trim().toLowerCase();
  const items = skillStats.filter(s => !f || s.name.toLowerCase().includes(f));
  const max = skillStats[0]?.count || 1;
  const total = skillStats.vacs || 1;
  $('#skillsTable').innerHTML = items.length ? `<table class="skills">${items.map((s, i) => `
    <tr data-skill="${esc(s.name)}"><td class="n">${i + 1}</td><td class="nm">${esc(s.name)}</td>
      <td class="bar"><span style="width:${Math.round(s.count / max * 100)}%"></span></td>
      <td class="c">${s.count}</td><td class="p">${Math.round(s.count / total * 100)}%</td></tr>`).join('')}</table>`
    : '<div class="empty">Нет навыков</div>';
}
function skillsText(sep) {
  const top = +$('#skillsTop').value || skillStats.length;
  const f = $('#skillsFilter').value.trim().toLowerCase();
  const items = skillStats.filter(s => !f || s.name.toLowerCase().includes(f)).slice(0, top);
  return sep === ', ' ? items.map(s => s.name).join(', ')
    : items.map((s, i) => `${i + 1}. ${s.name} — ${s.count} (${Math.round(s.count / skillStats.vacs * 100)}%)`).join('\n');
}
async function copyText(t, what) {
  try { await navigator.clipboard.writeText(t); alert(`Скопировано: ${what}`); }
  catch (e) { prompt('Скопируй вручную (Ctrl+C):', t); }
}
$('#skillsBtn').onclick = () => {
  const vacs = skillScope();
  skillStats = computeSkills(vacs);
  skillStats.vacs = vacs.length;
  const noSkills = vacs.filter(v => !(v.skills || []).length).length;
  $('#skillsTitle').textContent = `Навыки: ${skillStats.length} разных по ${vacs.length} вакансиям` + (selected.size > 1 ? ' (выделенные)' : ' (вся база)');
  $('#skillsHint').textContent = 'Считаются «Ключевые навыки» из вакансий hh: сколько вакансий требует навык и какая это доля.' +
    (noSkills ? ` У ${noSkills} вакансий работодатель навыки не указал.` : '');
  $('#skillsFilter').value = '';
  renderSkills();
  $('#skills').showModal();
};
$('#skillsFilter').oninput = renderSkills;
$('#copySkillsList').onclick = () => copyText(skillsText('\n'), 'список с количеством');
$('#copySkillsComma').onclick = () => copyText(skillsText(', '), 'навыки через запятую');
$('#skillsTable').onclick = e => {
  const tr = e.target.closest('tr[data-skill]');
  if (!tr) return;
  $('#q').value = tr.dataset.skill;
  $('#skills').close();
  render();
};

loadRows();
poll();
