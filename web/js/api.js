// Запросы к локальному серверу (app.py).
import { notice } from './ui.js';

async function request(path, body) {
  const options = body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Ошибка сервера');
  return data;
}

/** Опрос в фоне: об ошибке сообщает вызывающий. */
export const quietApi = request;

/** Запрос по действию пользователя: ошибка показывается окном. */
export async function api(path, body) {
  try {
    return await request(path, body);
  } catch (error) {
    notice('Не получилось', error instanceof TypeError ? 'Нет связи с приложением. Проверь, что запущен start.bat.' : error.message);
    throw error;
  }
}
