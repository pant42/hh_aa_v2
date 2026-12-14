// Выполняется ВНУТРИ вкладки hh.ru. Логика перенесена из hh-autoresponder2:
// найти форму отклика, заполнить анкету и письмо, и (в режиме auto) нажать «Откликнуться».
// Возвращает {status, reason, newQuestions?}; если клик увёл на другую страницу — Python вызовет run() ещё раз.
(function () {
    const H = window.HHCommon;
    const { wait, waitFor, qs, qsa, normText, isVisible, detectPageType, setNativeValue, realClick,
        isCaptchaDetected, QUESTION_SELECTORS, parseQuestions, answerQuestion, LETTER_SELECTORS,
        findLetterToggle, findLetterField, attachLetterAfterResponse, PROFILE } = H;

    const SEL = {
        responseModal: '[data-qa="vacancy-response-popup"]',
        submitButton: '[data-qa="vacancy-response-submit-popup"], [data-qa="vacancy-response-letter-submit"]',
        relocationConfirm: '[data-qa="relocation-warning-confirm"]',
        alreadyResponded: '[data-qa="already-responded-text"]',
        vacancyApply: '[data-qa="vacancy-response-link-top"], [data-qa="vacancy-response-link-bottom"]',
        serpCard: '[data-qa="vacancy-serp__vacancy"]',
    };
    const logs = [];
    const log = (m, l = 'info') => { logs.push(`[${l}] ${m}`); console.log('[HHApply]', m); };

    function letterFormScope() {
        const field = findLetterField();
        if (!field) return null;
        const form = field.closest('form');
        if (form) return form;
        let el = field.parentElement;
        for (let i = 0; el && i < 6; i++, el = el.parentElement) if (qs('button', el)) return el;
        return null;
    }

    function findSubmitButton() {
        const byQa = qsa(SEL.submitButton).find(isVisible);
        if (byQa) return byQa;
        const modal = qsa(SEL.responseModal).find(isVisible);
        const scope = modal || letterFormScope() || (detectPageType() === 'response' ? document.body : null);
        if (!scope) return null;
        return qsa('button', scope).find(b => isVisible(b) && !b.matches(SEL.vacancyApply) && !b.closest(SEL.serpCard) &&
            ['Откликнуться', 'Отправить'].includes(normText(b.textContent))) || null;
    }

    // «Резюме доставлено / Связаться с работодателем можно в чате» — отклик УЖЕ ушёл (быстрый отклик без формы).
    // У этой плашки бывает без старой метки data-qa, поэтому смотрим и по тексту — без карточек «похожих вакансий»
    // и без встроенного словаря переводов (textWithoutScripts). Текст пересчитываем не чаще раза в 0,5 с.
    const DELIVERED_TEXT_RE = /резюме доставлено|связаться с работодателем можно в чате|отклик отправлен|вы откликнулись на вакансию/i;
    let deliveredCache = { at: 0, hit: false };
    function deliveredByText() {
        const now = Date.now();
        if (now - deliveredCache.at > 500) {
            deliveredCache = { at: now, hit: DELIVERED_TEXT_RE.test(H.textWithoutScripts(document.body, SEL.serpCard)) };
        }
        return deliveredCache.hit;
    }
    const isDelivered = () => qsa(LETTER_SELECTORS.delivered).some(isVisible) || deliveredByText();

    function pageState() {
        if (isCaptchaDetected()) return 'captcha';
        if (qs(SEL.alreadyResponded)) return 'responded';
        if (isDelivered()) return 'delivered';
        if (qs(QUESTION_SELECTORS.taskBody) || findLetterField() || findLetterToggle() || findSubmitButton()) return 'form';
        if (detectPageType() === 'vacancy' && qs(SEL.vacancyApply)) return 'vacancy';
        return null;
    }

    async function openFromVacancyPage() {
        const btn = qsa(SEL.vacancyApply).find(isVisible) || qs(SEL.vacancyApply);
        btn.scrollIntoView({ block: 'center' });
        await wait(300);
        realClick(btn);
        return waitFor(() => {
            const reloc = qs(SEL.relocationConfirm);
            if (reloc && isVisible(reloc)) { reloc.click(); return null; }
            if (detectPageType() === 'response') return 'navigating';
            const s = pageState();
            return s === 'vacancy' ? null : s;
        }, 8000, 300);
    }

    async function fillQuestions(answers) {
        const blocks = qsa(QUESTION_SELECTORS.taskBody);
        const unanswered = [];
        for (const block of blocks) {
            await wait(250);
            const qEl = qs(QUESTION_SELECTORS.taskQuestion, block);
            if (!qEl) continue;
            const t = normText(qEl.innerText);
            const a = answers.find(x => normText(x.question) === t);
            const has = a && a.answer !== '' && a.answer != null && !(Array.isArray(a.answer) && !a.answer.length);
            if (!has || !(await answerQuestion(block, a.answer, log))) unanswered.push(t);
        }
        return unanswered;
    }

    async function attachLetter(letter) {
        let field = findLetterField();
        if (!field) {
            const toggle = findLetterToggle();
            if (toggle) { toggle.click(); field = await waitFor(findLetterField, 2500, 250); }
        }
        if (!field) return 'none';
        for (let i = 0; i < 3; i++) {
            field.focus();
            setNativeValue(field, letter);
            await wait(200);
            if (field.value === letter) return 'attached';
            await wait(400);
        }
        return false;
    }

    async function waitForSubmit(btn, ms) {
        const startUrl = location.href;
        const end = Date.now() + ms;
        let gone = 0;
        while (Date.now() < end) {
            await wait(300);
            if (isCaptchaDetected()) return 'captcha';
            if (qs(SEL.alreadyResponded) || isDelivered()) return 'success';  // «Резюме доставлено» — сразу успех
            if (location.href !== startUrl && detectPageType() !== 'response') return 'success';
            if (!isVisible(btn) && !findSubmitButton() && !isVisible(qs(SEL.responseModal))) { if (++gone >= 2) return 'success'; }
            else gone = 0;
        }
        return 'unclear';
    }

    const done = (status, reason, extra = {}) => ({ status, reason, logs, ...extra });

    // Для разбора, когда письмо не приложилось: HTML блока «Резюме доставлено»/кнопки письма и открытых окон
    function letterSnapshot() {
        const parts = [];
        const anchor = findLetterToggle() || qsa(LETTER_SELECTORS.delivered).find(isVisible) ||
            qsa('button, a, [role="button"]').find(b => isVisible(b) && /письм/i.test(normText(b.textContent)));
        let root = anchor;
        for (let i = 0; root && i < 5 && root.parentElement && root.parentElement !== document.body; i++) root = root.parentElement;
        if (root) parts.push('<!-- around letter button -->\n' + root.outerHTML);
        const f = findLetterField();
        if (f) {
            let box = f.closest('[role="dialog"], form') || f;
            for (let i = 0; box === f && i < 6 && box.parentElement; i++) box = box.parentElement;
            parts.push('<!-- letter field container -->\n' + box.outerHTML);
        }
        if (logs.length) parts.push('<!-- logs\n' + logs.join('\n') + '\n-->');
        qsa('[role="dialog"], [data-qa*="modal"], [data-qa*="popup"], [data-qa*="notification"], [role="alert"], [role="status"]').filter(isVisible)
            .forEach(d => parts.push('<!-- dialog -->\n' + d.outerHTML));
        // всплывашки/тосты живут вне <main> прямо в <body>
        const main = qs('main');
        [...document.body.children].filter(el => !(main && el.contains(main)) && !/^(SCRIPT|STYLE|NOSCRIPT|LINK)$/.test(el.tagName))
            .forEach(el => { const h = el.outerHTML; if (/[а-яё]/i.test(el.textContent || '')) parts.push('<!-- body child -->\n' + h); });
        // всё, где упомянуто письмо или доставка
        qsa('button, a, [role="button"], div, span').filter(el => !el.children.length && /письм|доставлен|откликнулись/i.test(el.textContent || ''))
            .slice(0, 10).forEach(el => { let r = el; for (let i = 0; i < 4 && r.parentElement; i++) r = r.parentElement; parts.push('<!-- text hit -->\n' + r.outerHTML); });
        if (!parts.length) parts.push('<!-- main -->\n' + (qs('main') || document.body).outerHTML);
        return location.href + '\n' + parts.join('\n\n').replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<svg[\s\S]*?<\/svg>/gi, '').replace(/ class="[^"]*"/g, '').slice(0, 120000);
    }

    // Отклик уже есть на странице — пробуем приложить письмо вдогонку (кроме режима «тест»)
    async function letterAfter(p) {
        if (p.mode === 'dry') return { att: false, extra: {} };
        const early = letterSnapshot();  // сразу, пока всплывашка «Резюме доставлено» не исчезла
        await waitFor(() => findLetterToggle() || findLetterField(), 3000, 300);
        const att = await attachLetterAfterResponse(document, log);
        return { att, extra: { letter: att ? 'attached' : 'none',
            snapshot: att ? '' : '<!-- ===== EARLY ===== -->\n' + early + '\n\n<!-- ===== AFTER ===== -->\n' + letterSnapshot() } };
    }

    window.HHApply = {
        pageState,
        letterSnapshot,
        // Форма уже заполнена (режим «жму сам»), а режим переключили на «автоматически» — нажимаем сами
        async submitNow() {
            if (pageState() === 'responded' || isDelivered()) return done('sent', 'Отправлено');
            const btn = findSubmitButton();
            if (!btn) return done('failed', 'Кнопка отправки не найдена');
            if (btn.disabled) return done('failed', 'Кнопка отправки неактивна (возможно, надо выбрать резюме)');
            btn.click();
            const res = await waitForSubmit(btn, 15000);
            if (res === 'captcha') return done('captcha', 'Капча после отправки');
            return res === 'success' ? done('sent', 'Отправлено автоматически') : done('failed', 'Отклик не подтвердился');
        },
        // Быстрый отклик: подсветить «Откликнуться» на странице вакансии — нажимает человек
        highlightQuick() {
            const b = qsa(SEL.vacancyApply).find(isVisible) || qs(SEL.vacancyApply);
            if (b) { b.scrollIntoView({ block: 'center' }); b.style.outline = '4px solid #ff9800'; b.style.outlineOffset = '3px'; }
            return !!b;
        },
        // После отклика: открыть поле письма, вставить текст, подсветить кнопку отправки письма. Отправляет человек
        async prepareLetter(letter) {
            let field = findLetterField();
            if (!field) {
                const toggle = findLetterToggle();
                if (toggle) { toggle.scrollIntoView({ block: 'center' }); toggle.click(); field = await waitFor(findLetterField, 3000, 250); }
            }
            if (!field) {
                try { await navigator.clipboard.writeText(letter); } catch (e) { /* без буфера обмена */ }
                return done('no_letter_ui', 'Не нашёл, куда приложить письмо');
            }
            field.scrollIntoView({ block: 'center' });
            field.focus();
            setNativeValue(field, letter);
            await wait(300);
            if (field.value !== letter) return done('no_letter_ui', 'Письмо не вставилось в поле');
            const b = H.findLetterSubmit(field);
            if (b) { b.style.outline = '4px solid #ff9800'; b.style.outlineOffset = '3px'; }
            return done('letter_ready', 'Письмо вставлено — нажми «Отправить» под письмом');
        },
        // Письмо ещё ждёт отправки? (поле видно и в нём текст)
        letterPending() {
            const f = findLetterField();
            return !!(f && isVisible(f) && f.value.trim());
        },
        // Подсветить кнопку и ждать, пока человек нажмёт сам (режим confirm)
        highlightSubmit() {
            const b = findSubmitButton();
            if (b) { b.scrollIntoView({ block: 'center' }); b.style.outline = '4px solid #ff9800'; b.style.outlineOffset = '3px'; }
            return !!b;
        },

        async run(p) {
            // p: {answers:[{question,answer}], letter, mode:'auto'|'confirm'|'dry', submitDelayMs}
            PROFILE.coverLetter = p.letter; // для письма «вдогонку» внутри hh-common
            let state = await waitFor(pageState, 15000, 300);
            if (state === 'captcha') return done('captcha', 'Капча');
            if (state === 'responded' || state === 'delivered') {
                // Python решит, старый это отклик или hh отправил резюме сразу при открытии страницы отклика
                const { att, extra } = await letterAfter(p);
                return done('responded_before', 'Отклик есть' + (att ? ', письмо приложено' : ', письмо не приложилось'), extra);
            }
            if (state === 'vacancy') {
                // hh может отправить резюме сразу при открытии страницы отклика (быстрый отклик без нажатия),
                // а плашка «Резюме доставлено» дорисовывается позже. Ждём её, прежде чем считать отклик неотправленным.
                const late = await waitFor(() => { const s = pageState(); return s === 'responded' || s === 'delivered' ? s : null; }, 6000, 300);
                if (late) {
                    const { att, extra } = await letterAfter(p);
                    return done('sent', 'Быстрый отклик: hh отправил резюме сразу' + (att ? ', письмо приложено' : ', ⚠ письмо не приложилось'), extra);
                }
                // Кнопка «Откликнуться» на странице вакансии может отправить отклик СРАЗУ, без формы и без письма
                // (быстрый отклик). Поэтому сами её жмём только в автоматическом режиме и только если разрешено.
                if (p.mode !== 'auto') {
                    if (p.mode === 'dry') return done('dry', 'Тест: быстрый отклик — «Откликнуться» не нажимал');
                    this.highlightQuick();
                    return done('quick_wait', 'Быстрый отклик: нажми «Откликнуться» сам — письмо вставлю сразу после');
                }
                if (!p.quickInAuto) return done('quick_skip', 'Быстрый отклик: сам не жму, чтобы не уйти без письма — пройдёт в режиме «жму сам»');
                state = await openFromVacancyPage();
                // hh часто показывает капчу именно после нажатия «Откликнуться»
                if (state === 'captcha') return done('captcha', 'Капча после «Откликнуться»');
                if (state === 'navigating' || state === null) return done('navigating', 'Переход на страницу отклика');
                if (state === 'responded' || state === 'delivered') {
                    const att = await attachLetterAfterResponse(document, log);
                    return done('sent', 'Быстрый отклик' + (att ? ', письмо вдогонку' : ' без письма'));
                }
            }
            if (state !== 'form') return done('failed', `Не дождался формы отклика (${location.pathname}${document.title ? ' — ' + document.title.slice(0, 60) : ''})`);

            const unanswered = await fillQuestions(p.answers || []);
            if (unanswered.length) {
                const newQuestions = parseQuestions(document).map(q => {
                    const prev = (p.answers || []).find(k => normText(k.question) === normText(q.question));
                    return prev && prev.answer ? { ...q, answer: prev.answer } : q;
                });
                return done('needs_answers', 'Нет ответа: ' + unanswered.map(q => '«' + q.slice(0, 70) + '»').join('; '), { newQuestions });
            }

            await wait(400);
            const letter = await attachLetter(p.letter);
            if (letter === false) return done('failed', 'Не вставилось письмо');

            await wait(500);
            const btn = findSubmitButton();
            if (!btn) return done('failed', 'Кнопка отправки не найдена');
            if (btn.disabled) return done('failed', 'Кнопка отправки неактивна (возможно, надо выбрать резюме)');
            if (p.mode === 'dry') return done('dry', 'Тест: всё заполнено, не отправлял');
            if (p.mode === 'auto' && letter !== 'attached' && !p.quickInAuto) {
                return done('quick_skip', 'В форме нет поля для письма: сам не отправляю — пройдёт в режиме «жму сам»');
            }
            if (p.mode === 'confirm') { this.highlightSubmit(); return done('ready', 'Заполнено, жду твоего нажатия', { letter }); }

            await wait(p.submitDelayMs || 5000);
            btn.click();
            const res = await waitForSubmit(btn, 15000);
            if (res === 'captcha') return done('captcha', 'Капча после отправки');
            if (res !== 'success') return done('failed', 'Отклик не подтвердился');
            if (letter !== 'attached') {
                await waitFor(() => findLetterToggle() || findLetterField(), 3000, 300);
                const att = await attachLetterAfterResponse(document, log);
                return done('sent', att ? 'Письмо приложено после отклика' : 'Отправлено без письма');
            }
            return done('sent', 'Отправлено с письмом');
        },
    };
})();
