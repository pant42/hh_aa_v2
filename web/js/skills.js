// Окно «Анализ требований»: какие ключевые навыки чаще просят в собранных вакансиях.
import { state } from './state.js';
import { notice, toast } from './ui.js';
import { $, copyText, esc, plural } from './util.js';
import { searchFor } from './view-all.js';

let stats = [];  // { name, count } по убыванию

function countSkills(rows) {
  const found = new Map();
  for (const row of rows) {
    const names = new Map((row.skills || []).map(name => [name.trim().toLowerCase().replace(/\s+/g, ' '), name.trim()]));
    names.delete('');
    for (const [key, name] of names) {
      const skill = found.get(key) || { name, count: 0 };
      skill.count += 1;
      found.set(key, skill);
    }
  }
  return [...found.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru'));
}

const share = count => `${Math.round(count / (state.rows.length || 1) * 100)}%`;

function filtered() {
  const text = $('#skillsFilter').value.trim().toLowerCase();
  return stats.filter(skill => skill.name.toLowerCase().includes(text));
}

function render() {
  $('#skillsTable').innerHTML = filtered().map(({ name, count }, i) => `<button type="button" class="skill" data-skill="${esc(name)}">
    <span class="number">${i + 1}</span><span>${esc(name)}</span><span class="meter"><i style="width: ${count / stats[0].count * 100}%"></i></span>
    <span class="number">${count}</span><span class="number">${share(count)}</span></button>`).join('') || '<div class="empty">Нет навыков</div>';
}

function open() {
  if (!state.rows.length) return notice('Список пуст', 'Сначала собери вакансии.');
  stats = countSkills(state.rows);
  const without = state.rows.filter(row => !row.skills?.length).length;
  $('#skillsTitle').textContent = `Анализ требований: ${plural(stats.length, 'навык', 'навыка', 'навыков')}`;
  $('#skillsHint').textContent = `Сколько из ${state.rows.length} вакансий просят навык. Нажми на навык, чтобы увидеть эти вакансии.`
    + (without ? ` Навыки не указаны у ${without}.` : '');
  $('#skillsFilter').value = '';
  render();
  return $('#skillsDlg').showModal();
}

export function initSkills() {
  const copy = async format => {
    const top = filtered().slice(0, +$('#skillsTop').value || undefined);
    toast(await copyText(format(top)) ? 'Скопировано' : 'Браузер не дал скопировать');
  };
  $('#skillsBtn').onclick = open;
  $('#skillsFilter').oninput = render;
  $('#skillsCopyList').onclick = () => copy(top => top.map(({ name, count }, i) => `${i + 1}. ${name} — ${count} (${share(count)})`).join('\n'));
  $('#skillsCopyComma').onclick = () => copy(top => top.map(skill => skill.name).join(', '));
  $('#skillsTable').onclick = event => {
    const skill = event.target.closest('[data-skill]')?.dataset.skill;
    if (!skill) return;
    $('#skillsDlg').close();
    searchFor(skill);
  };
}
