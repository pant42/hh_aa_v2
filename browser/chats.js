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
