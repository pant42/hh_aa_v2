// Общие данные дашборда и правила, по которым они читаются. Разметки здесь нет.
import { quietApi } from './api.js';
import { store } from './util.js';

export const GROUPS = [
  ['top', 'Идеально подходят', 'Стек, уровень и задачи совпадают с резюме'],
  ['medium', 'Подходят средне', 'Одно-два расхождения'],
  ['stretch', 'С натяжкой', 'Требования завышены, но похоже на твою специфику'],
];

export const state = {
  tab: 'all',
  rows: [],              // вакансии списка
  picks: null,           // подборка «Топ вакансий»
  chats: [],
  defaultLetter: '',     // письмо по умолчанию
  selected: null,        // открытая вакансия во «Всех вакансиях»
  expanded: new Set(),   // раскрытые вакансии в «Топе»
  details: new Map(),    // id -> полная вакансия: анкета, требования, описание
  server: {},            // последний ответ /api/state
  mode: store.get('applyMode'),
};

// ---------- перерисовка ----------
let listener = () => {};
export const onChange = callback => { listener = callback; };
export const changed = () => listener();

// ---------- чтение ----------
export const rowOf = id => state.rows.find(row => row.id === id);
export const isApplied = row => row.status === 'applied';
export const hasQuiz = row => !!(row.q_count || row.has_tests);
/** Вопросы есть, но их ещё не удалось прочитать: соберутся на странице отклика. */
export const quizUnread = row => !!row.has_tests && !row.q_count;

export const picksOf = group => (state.picks?.[group] || []).filter(pick => rowOf(pick.id));
export const pickedRows = () => GROUPS.flatMap(([group]) => picksOf(group).map(pick => rowOf(pick.id)));

// ---------- загрузка ----------
const stale = new Set();    // подробности устарели: показываем старые, пока не придут новые
const loading = new Set();

export async function loadRows() {
  const before = new Map(state.rows.map(row => [row.id, JSON.stringify(row)]));
  state.rows = await quietApi('/api/vacancies');
  for (const row of state.rows) if (before.has(row.id) && before.get(row.id) !== JSON.stringify(row)) stale.add(row.id);
  changed();
}
export async function loadPicks() { state.picks = await quietApi('/api/top'); changed(); }
export async function loadChats() { state.chats = await quietApi('/api/chats'); changed(); }
export async function loadLetter() { state.defaultLetter = (await quietApi('/api/letter')).text; }
export const loadAll = () => Promise.all([loadRows(), loadPicks(), loadChats()]);

export async function loadDetails(id) {
  loading.add(id);
  try {
    state.details.set(id, await quietApi(`/api/vacancy/${id}`));
    stale.delete(id);
  } finally {
    loading.delete(id);
  }
  changed();
}

/** Подробности вакансии; если их нет или они устарели — заодно запрашивает свежие. */
export function detailsOf(id) {
  if ((!state.details.has(id) || stale.has(id)) && !loading.has(id)) loadDetails(id).catch(() => {});
  return state.details.get(id);
}
