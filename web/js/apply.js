// Массовый отклик: из списка «Все вакансии» и из «Топа». Сначала показываем, что уйдёт, а что нет.
import { saveDrafts } from './form.js';
import { startJob } from './jobs.js';
import { isApplied, quizUnread, rowOf, state } from './state.js';
import { ask, notice } from './ui.js';
import { vacancies } from './util.js';

function plan(ids) {
  const pool = ids.map(rowOf).filter(row => row && !isApplied(row));
  const live = pool.filter(row => !row.struck);
  const going = live.filter(row => !row.q_missing);
  const count = test => going.filter(test).length;
  const { daily_limit: limit = Infinity, applied_today: today = 0 } = state.server;
  const left = Math.max(0, limit - today);
  const facts = [
    [live.length - going.length, 'с незаполненной анкетой: отклика не будет', 'warn'],
    [count(quizUnread), 'с анкетой, которую ещё не удалось прочитать: если на странице будут вопросы, отклик не уйдёт', 'warn'],
    [count(row => row.letter_state === 'default'), 'с требованием к письму, своё не написано: уйдёт письмо по умолчанию', 'bad'],
    [count(row => row.letter_state === 'incomplete'), 'со своим письмом, которое не выполняет требование: уйдёт как есть', 'bad'],
    [count(row => row.status === 'failed'), 'с прошлой ошибкой отклика: попробую ещё раз', ''],
    [pool.length - live.length, 'вычеркнуто: пропущу', ''],
    [Math.max(0, going.length - left), `сверх дневного лимита: сегодня осталось ${left}`, 'warn'],
  ].filter(([n]) => n > 0);
  return { going: going.map(row => row.id), facts };
}

async function applyTo(ids, { mode, quick, source }) {
  await saveDrafts(ids);
  const { going, facts } = plan(ids);
  if (!going.length) {
    return ask({ title: 'Откликаться пока не на что', text: 'Заполни анкеты или выбери другие вакансии.', facts, yes: 'Понятно', no: null });
  }
  const how = mode === 'auto' ? 'Будет автоотклик: система отправит всё сама, без подтверждения.'
    : 'Система откроет и заполнит каждую вакансию, «Откликнуться» в браузере нажмёшь сам.';
  const agreed = await ask({ title: `Откликнуться на ${vacancies(going.length)}?`, text: `${how} ${source}`, facts, yes: 'Откликнуться' });
  if (agreed) await startJob('apply', { ids: going, mode, quick, any_letter: true });
}

export const applyToList = rows => applyTo(rows.map(row => row.id),
  { mode: 'auto', quick: true, source: 'Беру вакансии, которые сейчас видны в списке.' });

export const applyToTop = rows => (rows.length
  ? applyTo(rows.map(row => row.id), { mode: state.mode, source: 'Беру вакансии из топа.' })
  : notice('Подборки пока нет', 'Сначала получи её на шаге 1.'));
