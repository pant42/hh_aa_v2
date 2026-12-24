// Обмен с нейронкой через файлы: скачать выгрузку с промптом, загрузить ответ.
import { toast } from './ui.js';
import { $, copyText, esc, readFiles } from './util.js';

let prompt = '';

async function download(files) {
  for (const { name } of files) {
    const link = Object.assign(document.createElement('a'), { href: `/exports/${encodeURIComponent(name)}`, download: name });
    link.click();
    await new Promise(resolve => setTimeout(resolve, 700));  // браузер не любит пачку скачиваний одновременно
  }
}

export async function showExport(title, result, next) {
  prompt = result.prompt;
  const copied = await copyText(prompt);
  await download(result.files);
  const total = result.files.reduce((sum, file) => sum + file.count, 0);
  $('#exportTitle').textContent = title;
  $('#exportInfo').innerHTML = `<p>Записей: <b>${total}</b>, файлов: <b>${result.files.length}</b>. ${copied ? 'Промпт скопирован.' : 'Промпт не скопировался, нажми кнопку ниже.'}</p>
    ${result.files.map(({ name, count }) => `<div><a href="/exports/${encodeURIComponent(name)}" download>${esc(name)}</a> · ${count}</div>`).join('')}
    <p class="hint">Проверь в ответе нейронки, что она увидела столько же: большие файлы иногда обрезаются.</p>`;
  $('#exportNext').textContent = next;
  $('#exportDlg').showModal();
}

export function chooseFiles(selector, onTexts) {
  $(selector).onchange = async event => {
    const texts = await readFiles(event.target);
    if (texts.length) await onTexts(texts);
  };
}

export function initExchange() {
  $('#copyPrompt').onclick = async () => toast(await copyText(prompt) ? 'Промпт скопирован' : 'Браузер не дал скопировать промпт');
}
