// Выполняется ВНУТРИ вкладки hh.ru на странице /chat. Читает список чатов и открывает нужные.
// Список виртуальный: в DOM только видимые строки, поэтому Python прокручивает его шагами и собирает всё.
(function () {
    const H = window.HHCommon;
    const { qs, qsa, normText } = H;

    const SEL = {
        cell: 'a[data-qa^="chatik-open-chat-"]',           // реклама «Курсы…» сюда не попадает
        title: '[data-qa="chat-cell-title"]',
        company: '[data-qa="chat-cell-subtitle"]',
        message: '[data-qa="chat-cell-last-message"], [class*="last-message-color"]',
        unread: '[data-qa="chatik-info-badges"]',
        own: '[data-qa^="status-icon-"]',                    // галочки «доставлено/прочитано» у твоего сообщения
        onlyUnread: 'input[data-qa="chatik-checkbox-only-unread"]',
    };

    const idOf = a => ((a.getAttribute('data-qa') || '').match(/chatik-open-chat-(\d+)/) ||
        (a.getAttribute('href') || '').match(/\/chat\/(\d+)/) || [])[1] || null;

    function colorOf(el) {
        const m = String(el && el.className || '').match(/last-message-color_([a-z]+)/);
        return m ? m[1] : '';
    }

    function scroller() {
        let el = qs(SEL.cell);
        while (el && el !== document.body) {
            const s = getComputedStyle(el);
            if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight) return el;
            el = el.parentElement;
        }
        return null;
    }

    window.HHChats = {
        ready() { return qsa(SEL.cell).length > 0 || /нет чатов|пока нет сообщений/i.test(document.body.innerText || ''); },

        // Видимые сейчас карточки
        cells() {
            return qsa(SEL.cell).map(a => {
                const msgEl = qs(SEL.message, a);
                const badge = qs(SEL.unread, a);
                return {
                    id: idOf(a),
                    url: new URL(a.getAttribute('href') || '', location.href).pathname,
                    title: normText((qs(SEL.title, a) || {}).textContent),
                    company: normText((qs(SEL.company, a) || {}).textContent),
                    message: msgEl ? (msgEl.innerText || msgEl.textContent || '').trim() : '',
                    color: colorOf(msgEl),
                    unread: badge ? (parseInt(normText(badge.textContent), 10) || 1) : 0,
                    own: !!qs(SEL.own, a),
                };
            }).filter(c => c.id);
        },

        // Прокрутка списка: вниз на экран; {atEnd} — дальше некуда
        scroll(toTop = false) {
            const s = scroller();
            if (!s) return { atEnd: true };
            if (toTop) { s.scrollTop = 0; return { atEnd: false }; }
            const before = s.scrollTop;
            s.scrollTop += Math.max(200, s.clientHeight * 0.8);
            return { atEnd: s.scrollTop === before };
        },

        // ---------- открытый чат /chat/<id>: переписка и варианты ответа ----------
        // Разметка чата hh не документирована, поэтому поиск мягкий: элементы с data-qa про message/bubble,
        // самые глубокие из них — сообщения; кнопки в ленте (не в списке чатов и не в поле ввода) — варианты ответа.
        _leaves() {
            const isCand = el => /message|bubble/i.test(el.getAttribute('data-qa') || '');
            return qsa('[data-qa]').filter(el => isCand(el) && !el.closest(SEL.cell) && !el.closest('textarea, form, [contenteditable="true"]')
                && normText(el.innerText || '').length > 0
                && !qsa('[data-qa]', el).some(isCand));
        },
        _pane(leaves) {
            if (!leaves.length) return null;
            let p = leaves[0].parentElement;
            while (p && !leaves.every(l => p.contains(l))) p = p.parentElement;
            return p;
        },
        // Разметка hh (декабрь 2026): сообщение — [data-qa="chatik-chat-message-<id>"], текст — chat-bubble-text,
        // своё — пузырь с классом *outgoing* / обёртка message-my, варианты — кнопки в пузыре работодателя.
        _hhMessages() { return qsa('[data-qa^="chatik-chat-message-"]').filter(el => /^chatik-chat-message-\d+$/.test(el.getAttribute('data-qa'))); },
        _HH_UI: /^(напомнить об отклике|добавить сопроводительное|показать|скрыть|ещё|еще|свернуть|развернуть)$/i,
        threadReady() { return this._hhMessages().length > 0 || this._leaves().length > 0; },
        thread() {
            const els = this._hhMessages();
            if (els.length) {
                const messages = [];
                for (const el of els) {
                    const text = qsa('[data-qa="chat-bubble-text"]', el).map(t => (t.innerText || t.textContent || '').trim()).filter(Boolean).join('\n');
                    if (!text) continue;  // дата, «непрочитанные», «присоединился к чату»
                    const me = !!el.querySelector('[class*="outgoing"], [class*="message-my"]');
                    messages.push({ me, text });
                }
                // Варианты ответа работодателя — кнопки в блоке buttons-wrapper под последним сообщением.
                // Подсказки hh («Можно без опыта?») лежат в другом блоке и сюда не попадают.
                const last = messages[messages.length - 1];
                const options = last && !last.me ? [...new Set(qsa('[class*="buttons-wrapper"] button')
                    .filter(b => !b.closest(SEL.cell))
                    .map(b => normText(b.innerText || b.textContent))
                    .filter(t => t && t.length <= 120 && !this._HH_UI.test(t)))] : [];
                return { messages, options, raw: '' };
            }
            return this._threadGeneric();
        },
        // ---- отправка ответа (вызывает Python: сначала вариант, потом текст) ----
        // Кнопка-вариант под последним сообщением работодателя: нажать, если текст совпадает
        pickOption(text) {
            const want = normText(text).toLowerCase();
            const b = qsa('[class*="buttons-wrapper"] button').filter(b => !b.closest(SEL.cell))
                .find(b => normText(b.innerText || b.textContent).toLowerCase() === want);
            if (!b || b.disabled) return false;
            b.click();
            return true;
        },
        inputReady() { return !!qs('[data-qa="chatik-message-input"] textarea'); },
        // Кнопка «Отправить» появляется в поле ввода, когда в нём есть текст
        clickSend() {
            const box = qs('[data-qa="chatik-message-input"]');
            if (!box) return false;
            const b = qsa('button', box).find(b => {
                const id = `${b.getAttribute('data-qa') || ''} ${b.getAttribute('aria-label') || ''} ${b.title || ''}`;
                return /send|отправ/i.test(id) && !/upload|file|voice|record/i.test(id) && !b.disabled;
            });
            if (!b) return false;
            b.click();
            return true;
        },
        // Ушло ли сообщение: среди последних своих сообщений есть текст, начинающийся так же
        sentLike(text) {
            const key = s => normText(s).toLowerCase().slice(0, 60);
            const want = key(text);
            return this.thread().messages.slice(-4).some(m => m.me && key(m.text) === want);
        },
        lastIsMine() { const m = this.thread().messages; return !!(m.length && m[m.length - 1].me); },

        _threadGeneric() {
            const leaves = this._leaves();
            const pane = this._pane(leaves);
            const mid = pane ? pane.getBoundingClientRect().left + pane.getBoundingClientRect().width / 2 : innerWidth / 2;
            const mine = el => {
                for (let e = el; e && e !== pane; e = e.parentElement) {
                    const tag = (e.getAttribute('data-qa') || '') + ' ' + String(e.className || '');
                    if (/(^|[-_\s])(my|own|outgoing|applicant)([-_\s]|$)/i.test(tag)) return true;
                    if (/(^|[-_\s])(employer|incoming|companion|interlocutor)([-_\s]|$)/i.test(tag)) return false;
                }
                const r = el.getBoundingClientRect();
                return r.left + r.width / 2 > mid;  // свои сообщения hh рисует справа
            };
            const messages = leaves.map(el => ({ me: mine(el), text: (el.innerText || '').trim() }))
                .filter((m, i, a) => m.text && (i === 0 || a[i - 1].text !== m.text));
            const scope = pane || document.body;
            const options = [...new Set(qsa('button, [role="button"]', scope)
                .filter(b => !b.closest(SEL.cell) && !b.closest('form') && !b.querySelector('svg:only-child'))
                .map(b => normText(b.innerText || b.textContent))
                .filter(t => t && t.length <= 80 && !/^(отправить|ещё|еще|показать|скрыть|копировать|ответить)$/i.test(t)))];
            const raw = (pane ? pane.innerText : '').trim().slice(0, 6000);
            return { messages, options, raw };
        },

        // Фильтр «Только непрочитанные». true — переключили (список перезагрузится)
        onlyUnread() {
            const cb = qs(SEL.onlyUnread) ||
                (qsa('label').find(l => /только непрочитанные/i.test(l.textContent || '')) || { querySelector: () => null })
                    .querySelector('input[type="checkbox"]');
            if (cb && !cb.checked) { (cb.closest('label') || cb).click(); return true; }
            return false;
        },
    };
})();
