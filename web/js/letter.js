// Окно «Письмо по умолчанию».
import { api } from './api.js';
import { loadLetter, state } from './state.js';
import { toast } from './ui.js';
import { $ } from './util.js';

export function initLetter() {
  $('#letterBtn').onclick = async () => {
    await loadLetter();
    $('#letterText').value = state.defaultLetter;
    $('#letterDlg').showModal();
  };
  $('#letterSave').onclick = async () => {
    const text = $('#letterText').value.trim();
    await api('/api/letter', { text });
    state.defaultLetter = text;
    $('#letterDlg').close();
    toast('Письмо сохранено');
  };
}
