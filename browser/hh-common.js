// ============================================================
//  HH COMMON — общие данные и утилиты для всех скриптов HH
//  Подключается через @require ПЕРЕД основным скриптом:
//    hh-autoapply.user.js, hh-autoresponder.user.js, hh-vacinfo.user.js
//  Всё доступно через window.HHCommon.
// ============================================================
window.HHCommon = (function () {
    'use strict';

    // ============================================================
    //  ПРОФИЛЬ (единое место для персональных данных)
    // ============================================================
    const PROFILE = {
        // Шаблон сопроводительного письма (используют autoapply и autoresponder)
        // v2 подставляет сюда письмо из config/cover_letter.txt перед каждым откликом
        coverLetter: '',
    };

    const CAPTCHA_IGNORE_WARNING =
        'ВНИМАНИЕ!\n\n' +
        'Работа без остановки с игнорированием капчи возможна, но за корректную работу скрипта, ' +
        'сохранность аккаунта и корректную обработку откликов никто не отвечает.\n\n' +
        'При капче скрипт закроет её окно, пропустит вакансию и продолжит.\n\n' +
        'Включить?';

    // ============================================================
    //  DOM-УТИЛИТЫ
    // ============================================================
    function wait(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    // Ждёт, пока fn() вернёт truthy-значение
    async function waitFor(fn, timeoutMs = 15000, intervalMs = 300) {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            const value = fn();
            if (value) return value;
            await wait(intervalMs);
        }
        return null;
    }

    function qs(selector, parent = document) { return parent.querySelector(selector); }
    function qsa(selector, parent = document) { return Array.from(parent.querySelectorAll(selector)); }

    // Нормализация текста: неразрывные пробелы и переносы → один пробел
    function normText(value) {
        return (value || '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
    }

    // Элемент реально отображается (hh держит закрытые модалки в DOM)
    function isVisible(el) {
        return !!el && document.documentElement.contains(el) && el.getClientRects().length > 0;
    }

    // Текст страницы с коротким кэшем: циклы опроса (каждые 100–300 мс) не перечитывают
    // огромный DOM по нескольку раз за итерацию
    const PAGE_TEXT_TTL = 200;
    let pageTextCache = { at: 0, text: '' };
    function pageText() {
        const now = Date.now();
        if (now - pageTextCache.at > PAGE_TEXT_TTL) {
            pageTextCache = { at: now, text: textWithoutScripts(document.body) };
        }
        return pageTextCache.text;
    }

    /**
     * Текст без <script>/<style>/<template>/<noscript>. В КАЖДУЮ страницу hh встроен словарь переводов
     * со всеми фразами интерфейса («Вы откликнулись», «Пройдите капчу», «Вам отказали»…) — искать по
     * textContent целиком нельзя, найдётся всегда. excludeSelector — ещё и пропустить такие блоки
     * (например, карточки «похожих вакансий»).
     */
    const NON_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT']);
    function textWithoutScripts(root, excludeSelector = '') {
        if (!root) return '';
        const doc = root.ownerDocument || root;
        const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                const parent = node.parentElement;
                if (!parent) return NodeFilter.FILTER_ACCEPT;
                if (NON_TEXT_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
                if (excludeSelector && parent.closest(excludeSelector)) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
            },
        });
        const parts = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) parts.push(node.nodeValue);
        return normText(parts.join(' '));
    }

    // Страница вакансии/отклика показывает, что отклик уже был (или приглашение/отказ).
    // Карточки «похожих вакансий» не учитываем — там свои пометки
    const RESPONDED_TEXT_RE = /Вы откликнулись(?!\s*\d)|Вы уже откликались|Вас пригласили|Ваc пригласили|Вам отказали|Вы отказались|Резюме доставлено|Связаться с работодателем можно в чате/i;
    const RESPONDED_SELECTOR = '[data-qa="already-responded-text"], [data-qa="responded-success-attach-cover-letter"], ' +
        '[data-qa="vacancy-response-link-view-topic"]';
    const SERP_CARD_SELECTOR = '[data-qa="vacancy-serp__vacancy"]';
    function isRespondedDocument(doc) {
        if (qsa(RESPONDED_SELECTOR, doc).some(el => !el.closest(SERP_CARD_SELECTOR))) return true;
        return RESPONDED_TEXT_RE.test(textWithoutScripts(doc.body, SERP_CARD_SELECTOR));
    }

    // Экранирование для вставки в innerHTML (данные со страницы пишет работодатель)
    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // Только http(s)-ссылки: javascript: и прочее в href не пускаем
    function safeUrl(value) {
        return /^https?:\/\//i.test(String(value || '')) ? String(value) : '#';
    }

    function detectPageType() {
        const url = location.href;
        if (url.includes('/search/vacancy')) return 'search';
        if (url.includes('/applicant/vacancy_response')) return 'response';
        if (url.includes('/vacancy/')) return 'vacancy';
        return 'unknown';
    }

    // ID вакансии из ссылки вида /vacancy/123 или ...?vacancyId=123
    function vacancyIdFromUrl(url) {
        const m = String(url || '').match(/\/vacancy\/(\d+)/) || String(url || '').match(/[?&]vacancyId=(\d+)/);
        return m ? m[1] : null;
    }

    // Записывает значение в поле так, чтобы React его увидел
    function setNativeValue(element, text) {
        const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        // Очистка обязательна: иначе текст может задублироваться
        setter.call(element, '');
        element.dispatchEvent(new Event('input', { bubbles: true }));
        setter.call(element, text);
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        element.dispatchEvent(new Event('blur', { bubbles: true }));
        // Визуальный клон magritte (textarea с автовысотой)
        try {
            const wrapper = element.closest('[data-qa="textarea-native-wrapper"]') || element.parentElement;
            const clonePre = wrapper && wrapper.querySelector('pre');
            if (clonePre) clonePre.textContent = text;
        } catch (e) { /* не критично */ }
    }

    // Клик, который понимают React-кнопки magritte (полная последовательность событий)
    function realClick(el) {
        const target = (el.closest && el.closest('button, [role="button"], a')) || el;
        const opts = { bubbles: true, cancelable: true, view: window };
        try {
            target.dispatchEvent(new PointerEvent('pointerdown', opts));
            target.dispatchEvent(new MouseEvent('mousedown', opts));
            target.dispatchEvent(new PointerEvent('pointerup', opts));
            target.dispatchEvent(new MouseEvent('mouseup', opts));
        } catch (e) { /* не критично */ }
        target.click();
    }

    function pressEscape(target) {
        const opts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
        target.dispatchEvent(new KeyboardEvent('keydown', opts));
        target.dispatchEvent(new KeyboardEvent('keyup', opts));
    }

    function visibleDialogs() {
        return qsa('[role="dialog"]').filter(isVisible);
    }

    // Закрывает модальное окно: кнопка с текстом → крестик в шапке → Escape
    async function closeDialog(dialog, buttonText) {
        if (!dialog) return true;
        const candidates = [];
        if (buttonText) {
            const footer = qs('[data-qa="modal-footer"]', dialog) || dialog;
            const byText = qsa('button, [role="button"]', footer).find(b => normText(b.textContent) === buttonText);
            if (byText) candidates.push(byText);
        }
        const headerBtn = qs('[data-qa="modal-header"] button', dialog);
        if (headerBtn) candidates.push(headerBtn);
        const qaClose = qs('[data-qa="response-popup-close"]', dialog);
        if (qaClose) candidates.push(qaClose);

        for (const btn of candidates) {
            try { btn.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' }); } catch (e) { /* не критично */ }
            realClick(btn);
            await wait(500);
            if (!isVisible(dialog)) return true;
        }
        pressEscape(dialog);
        pressEscape(document);
        await wait(500);
        return !isVisible(dialog);
    }

    // ============================================================
    //  СОПРОВОДИТЕЛЬНОЕ ПИСЬМО
    // ============================================================
    const LETTER_SELECTORS = {
        // Кнопки «Приложить письмо»: в форме отклика, в окне-предупреждении и в блоке
        // «Резюме доставлено» после быстрого отклика (там отклик уже ушёл, письмо прикладывается вдогонку)
        toggle: '[data-qa="vacancy-response-letter-toggle"], [data-qa="vacancy-response-letter-toggle-text"], ' +
            '[data-qa="add-cover-letter"], [data-qa="responded-success-attach-cover-letter"], ' +
            '[data-qa="responded-success-attach-cover-letter-text"]',
        // Блок «Резюме доставлено»: отклик уже отправлен без письма
        delivered: '[data-qa="responded-success-attach-cover-letter"], [data-qa="responded-success-attach-cover-letter-text"]',
        // Поле письма: в модалке/форме отклика и во встроенной форме после «Приложить письмо»
        input: '[data-qa="vacancy-response-popup-form-letter-input"], form[id^="cover-letter-"] textarea[name="text"], ' +
            '[data-qa="textarea-native-wrapper"] textarea',
        // Кнопка отправки именно письма (не отклика)
        submit: '[data-qa="vacancy-response-letter-submit"]',
    };
    // «Приложить письмо», «Приложить сопроводительное», «Добавить сопроводительное письмо»...
    const LETTER_TOGGLE_TEXT_RE = /(приложить|добавить|написать) (сопроводительное|письмо)/i;
    const LETTER_SUBMIT_TEXT_RE = /^(отправить|сохранить|прикрепить|приложить|готово)( письмо| сопроводительное( письмо)?)?$/i;

    // Кнопка «Приложить письмо» в пределах scope: по data-qa, иначе по тексту
    function findLetterToggle(scope = document) {
        const byQa = qsa(LETTER_SELECTORS.toggle, scope).find(isVisible);
        if (byQa) {
            // метка может стоять на целом блоке «Резюме доставлено» — тогда нужна кнопка внутри него
            return byQa.closest('button, [role="button"], label') ||
                qsa('button, [role="button"], a', byQa).find(isVisible) || byQa;
        }
        return qsa('button, [role="button"]', scope)
            .find(b => isVisible(b) && LETTER_TOGGLE_TEXT_RE.test(normText(b.textContent))) || null;
    }

    // Видимое поле письма (текстовые поля анкеты не считаются)
    function findLetterField(scope = document) {
        return qsa(LETTER_SELECTORS.input, scope)
            .find(el => isVisible(el) && !el.closest('[data-qa="task-body"]')) || null;
    }

    // Кнопка отправки письма: по data-qa, иначе «Отправить»/«Сохранить» рядом с полем письма
    function findLetterSubmit(field) {
        const byQa = qsa(LETTER_SELECTORS.submit).find(isVisible);
        if (byQa) return byQa;
        const ok = b => isVisible(b) && LETTER_SUBMIT_TEXT_RE.test(normText(b.textContent)) &&
            !b.matches(LETTER_SELECTORS.toggle) && !b.closest(LETTER_SELECTORS.toggle);
        let el = field && field.parentElement;
        for (let i = 0; el && i < 12; i++, el = el.parentElement) {
            const btn = qsa('button, [role="button"], input[type="submit"]', el).find(ok);
            if (btn) return btn;
        }
        // кнопка может жить в футере окна, вне ветки с полем
        const box = field && field.closest('[role="dialog"], form, [data-qa*="modal"], [data-qa*="popup"]');
        return (box && qsa('button, [role="button"]', box).find(ok)) ||
            qsa('[data-qa*="letter-submit"], [data-qa*="cover-letter-submit"]').find(isVisible) || null;
    }

    /**
     * Письмо вдогонку: отклик уже есть («Резюме доставлено» или «Вы откликнулись» + «Сопроводительное письмо — Добавить»).
     * Открывает поле, вставляет письмо и жмёт ТОЛЬКО кнопку отправки письма. true — письмо ушло.
     */
    async function attachLetterAfterResponse(scope = document, log = () => {}) {
        let field = findLetterField(scope);
        if (!field) {
            const toggle = findLetterToggle(scope);
            if (!toggle) return false;
            log('Отклик уже есть — прикладываю сопроводительное письмо вдогонку...', 'step');
            toggle.scrollIntoView({ block: 'center' });
            toggle.click();
            field = await waitFor(() => findLetterField(scope), 3000, 250);
        }
        if (!field) {
            log('Поле письма после «Приложить письмо» не появилось', 'warn');
            return false;
        }
        field.focus();
        setNativeValue(field, PROFILE.coverLetter);
        await wait(400);
        // кнопка может появиться/включиться не сразу после ввода текста
        const button = await waitFor(() => { const b = findLetterSubmit(field); return b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' ? b : null; }, 3000, 250);
        if (!button) {
            const b = findLetterSubmit(field);
            log(b ? `Кнопка письма неактивна: «${normText(b.textContent)}»` : 'Кнопка отправки письма не найдена', 'warn');
            return false;
        }
        button.click();
        const sent = await waitFor(() => !isVisible(field), 6000, 300);
        log(sent ? 'Сопроводительное письмо приложено' : 'Не дождался отправки письма', sent ? 'success' : 'warn');
        return !!sent;
    }

    // ============================================================
    //  ВОПРОСЫ РАБОТОДАТЕЛЯ (формат JSON общий для всех скриптов)
    //  { question, type: 'radio'|'checkbox'|'textarea'|'input', options?: [], answer: '' }
    // ============================================================
    const QUESTION_SELECTORS = {
        taskBody: '[data-qa="task-body"]',
        taskQuestion: '[data-qa="task-question"]',
        optionText: '[data-qa="cell-text-content"]',
    };

    // Карточка в выдаче, на которую уже откликались
    function isRespondedCard(card) {
        if (!card) return false;
        if (card.querySelector('[data-qa="vacancy-serp__vacancy_responded"], [data-qa="vacancy-serp__vacancy_invited"], ' +
            '[data-qa="vacancy-serp__vacancy_discard"], [data-qa*="vacancy-serp__vacancy_rejected"]')) return true;
        // v2: не только «Вы откликнулись», но и приглашение / отказ — на такие тоже уже откликались
        return /Вы откликнулись|Вас пригласили|Вам отказали|Вы отказались|Резюме доставлено|Отказ работодателя/i
            .test(normText(card.textContent));
    }

    // Вариант ответа, к которому hh добавляет поле для своего текста
    const CUSTOM_OPTION_RE = /свой вариант|другое|иное|other/i;

    /**
     * Разбирает вопросы со страницы отклика (текущий документ или загруженный через fetch).
     * Типы (как их заполняет answerQuestion):
     *   radio    — один вариант, answer: "текст варианта"
     *   checkbox — несколько вариантов, answer: ["вариант 1", "вариант 2"]
     *   textarea / input — свободный текст, answer: "текст"
     *   customOptions — варианты со своим полем ввода, answer: { option: "Свой вариант", text: "..." }
     */
    function parseQuestions(root = document) {
        const optionText = (label) => {
            const t = qs(QUESTION_SELECTORS.optionText, label);
            return t ? normText(t.textContent) : '';
        };
        return qsa(QUESTION_SELECTORS.taskBody, root).map(block => {
            const questionEl = qs(QUESTION_SELECTORS.taskQuestion, block);
            const item = { question: questionEl ? normText(questionEl.innerText || questionEl.textContent) : 'Текст вопроса не найден' };
            const radios = qsa('input[type="radio"]', block);
            const choice = radios.length ? radios : qsa('input[type="checkbox"]', block);
            if (choice.length) {
                item.type = radios.length ? 'radio' : 'checkbox';
                const labels = choice.map(input => input.closest('label')).filter(Boolean);
                item.options = labels.map(optionText).filter(Boolean);
                const custom = labels
                    .filter(l => qs('input[type="text"], textarea', l) || CUSTOM_OPTION_RE.test(l.textContent))
                    .map(optionText)
                    .filter(Boolean);
                if (custom.length) item.customOptions = custom;
            } else {
                const field = qs('textarea', block) || qs('input[type="text"]', block);
                item.type = field ? field.tagName.toLowerCase() : 'unknown';
            }
            // Пусто — строкой: пустой массив респондер принял бы за ответ и отправил отклик без выбора
            item.answer = '';
            return item;
        });
    }

    // Выбирает вариант ответа (radio/checkbox) по тексту подписи. Возвращает label или null
    function clickOption(inputs, text) {
        const target = inputs.find(el => {
            const label = el.closest('label');
            const labelText = label && label.querySelector(QUESTION_SELECTORS.optionText);
            return labelText && normText(labelText.textContent) === normText(text);
        });
        if (!target) return null;
        // Повторный клик по уже отмеченному чекбоксу снял бы отметку
        if (!target.checked) target.click();
        return target.closest('label');
    }

    // Поле для своего текста: в т.ч. <input> без атрибута type
    const FREE_TEXT_SELECTOR = 'textarea, input[type="text"], input:not([type])';

    // Вариант «Свой вариант» / «Другое» среди radio/checkbox
    function findCustomOptionLabel(inputs) {
        return inputs.map(el => el.closest('label')).filter(Boolean).find(l => {
            const t = qs(QUESTION_SELECTORS.optionText, l);
            return qs(FREE_TEXT_SELECTOR, l) || CUSTOM_OPTION_RE.test(normText(t ? t.textContent : l.textContent));
        }) || null;
    }

    // Вводит текст так, чтобы React его принял: нативный setter, а если не принялся — как набор с клавиатуры
    async function fillText(el, text) {
        el.focus();
        setNativeValue(el, text);
        await wait(200);
        if (el.value === text) return true;
        try {
            el.focus();
            el.select();
            document.execCommand('insertText', false, text);
        } catch (e) { /* не критично */ }
        await wait(200);
        return el.value === text;
    }

    /**
     * Заполняет один вопрос на странице. Возвращает true, если все ответы выставлены.
     * answer: строка | { option, text } (свой вариант) | массив таких значений (мультивыбор)
     */
    async function answerQuestion(block, answer, log = () => {}) {
        const radioButtons = qsa('input[type="radio"]', block);
        const options = radioButtons.length ? radioButtons : qsa('input[type="checkbox"]', block);
        const textField = qs('textarea', block) || qs('input[type="text"]', block);
        const answers = Array.isArray(answer) ? answer : [answer];
        let ok = true;

        for (const single of answers) {
            const isObject = typeof single === 'object' && single !== null;
            let optionText = isObject ? single.option : single;
            let customText = isObject ? single.text : null;

            if (options.length) {
                let label = clickOption(options, optionText);
                if (!label && !isObject) {
                    // Модель написала свой текст строкой, а такого варианта нет — кладём его в «Свой вариант»
                    const customLabel = findCustomOptionLabel(options);
                    if (customLabel) {
                        customText = optionText;
                        optionText = normText((qs(QUESTION_SELECTORS.optionText, customLabel) || customLabel).textContent);
                        label = clickOption(options, optionText);
                        if (label) log(`   -> Варианта нет в списке — пишу его в "${optionText}"`, 'info');
                    }
                }
                if (!label) {
                    log(`   -> Не удалось найти вариант: "${optionText}"`, 'error');
                    ok = false;
                    continue;
                }
                log(`   -> Выбран ответ: "${optionText}"`, 'success');
                const isCustom = !!qs(FREE_TEXT_SELECTOR, label) || CUSTOM_OPTION_RE.test(normText(optionText));
                if (isCustom || customText) {
                    // Поле «Своего варианта» hh рисует только после выбора — ждём его до 2 сек
                    const customInput = await waitFor(() => qs(FREE_TEXT_SELECTOR, label) ||
                        qsa(FREE_TEXT_SELECTOR, block).find(el => isVisible(el) && !el.disabled), 2000, 200);
                    if (customInput && customText) {
                        log(`   -> Заполняю "Свой вариант" текстом: "${customText}"`, 'success');
                        if (!(await fillText(customInput, String(customText)))) {
                            log('   -> Текст в поле "Своего варианта" не принялся', 'error');
                            ok = false;
                        }
                    } else if (customInput) {
                        if (!customInput.value.trim()) {
                            // Пустой «Свой вариант» не отправляем: вакансия уйдёт на доработку
                            log(`   -> Выбран "${optionText}", но текста для него нет — поле пустое`, 'error');
                            ok = false;
                        }
                    } else if (customText) {
                        // Без поля отправлять нельзя: работодатель получит «Свой вариант» без текста
                        log('   -> Не найдено поле для "Своего варианта" — вопрос не отвечен (HTML блока — в консоли)', 'error');
                        console.log('[HH] Вопрос со «Своим вариантом», поле не найдено. HTML блока:\n', block.outerHTML.slice(0, 5000));
                        ok = false;
                    }
                }
            } else if (textField) {
                if (!(await fillText(textField, String(optionText)))) {
                    log('   -> Текст ответа не принялся в поле', 'error');
                    ok = false;
                }
            } else {
                log('   -> В блоке вопроса нет полей для ответа', 'error');
                ok = false;
            }
            if (answers.length > 1) await wait(100); // Небольшая пауза между выбором опций
        }
        return ok;
    }

    // ============================================================
    //  КАПЧА
    // ============================================================
    const CAPTCHA_SELECTOR = '[data-qa="account-captcha-picture"], [data-qa="account-captcha-input"], ' +
        '[data-qa="account-captcha-error"], img[src*="/captcha/picture"], ' +
        // v2: SmartCaptcha / капча в iframe и прочие новые варианты
        'iframe[src*="captcha" i], iframe[title*="captcha" i], [data-qa*="captcha" i], [data-testid*="captcha" i]';
    const CAPTCHA_TEXT_RE = /пройдите капчу|подтвердите, что вы не робот|подтвердить, что вы не робот|я не робот|введите символы с картинки/i;
    // innerText заставляет браузер пересчитать вёрстку всей страницы — делаем это не чаще раза в 2 сек
    const CAPTCHA_FULLTEXT_TTL = 2000;
    let captchaFullText = { at: 0, found: false };

    // Капча: модал «Пройдите капчу» или полностраничный редирект на /captcha
    function isCaptchaDetected() {
        if (qsa(CAPTCHA_SELECTOR).some(isVisible)) return true;
        if (/\/captcha/i.test(location.href)) return true;
        if (getCaptchaDialog()) return true;
        const now = Date.now();
        if (now - captchaFullText.at > CAPTCHA_FULLTEXT_TTL) {
            // innerText не включает скрытые элементы — закрытая капча не даёт ложных срабатываний
            captchaFullText = { at: now, found: CAPTCHA_TEXT_RE.test(normText(document.body ? document.body.innerText : '')) };
        }
        return captchaFullText.found;
    }

    function getCaptchaDialog() {
        return visibleDialogs().find(d =>
            qs(CAPTCHA_SELECTOR, d) || CAPTCHA_TEXT_RE.test(normText(d.textContent))
        ) || null;
    }

    // Капча в чужом документе (ответ fetch)
    function isCaptchaDocument(doc, url) {
        if (/\/captcha/i.test(url || '')) return true;
        return !!doc.querySelector(CAPTCHA_SELECTOR) || CAPTCHA_TEXT_RE.test(textWithoutScripts(doc.body));
    }

    // Закрыть окно капчи. true — закрыто
    async function dismissCaptchaDialog() {
        const dialog = getCaptchaDialog();
        if (!dialog) return false;
        captchaFullText.at = 0;
        return closeDialog(dialog, null);
    }

    // ============================================================
    //  ПАНЕЛИ: лог, перетаскивание, модалки, скачивание
    // ============================================================
    const LOG_STYLES = {
        info: 'color: #2196F3; font-weight: bold',
        success: 'color: #4CAF50; font-weight: bold',
        warn: 'color: #FF9800; font-weight: bold',
        error: 'color: #F44336; font-weight: bold',
        step: 'color: #9C27B0; font-weight: bold',
    };

    /**
     * Логгер: пишет в консоль и в лог-панель скрипта.
     * @param {string} prefix - префикс в консоли, например '[HH-AutoApply]'
     * @param {string} logElId - id контейнера лога в панели
     * @param {string} classPrefix - префикс CSS-класса строки ('log-' → 'log-info')
     */
    function createLogger(prefix, logElId, classPrefix = 'log-') {
        return function log(msg, type = 'info') {
            console.log(`%c${prefix} ${msg}`, LOG_STYLES[type] || LOG_STYLES.info);
            const logEl = document.getElementById(logElId);
            if (!logEl) return;
            const line = document.createElement('div');
            line.className = classPrefix + type;
            line.textContent = `[${new Date().toLocaleTimeString('ru-RU')}] ${msg}`;
            logEl.appendChild(line);
            // Ограничиваем количество строк, чтобы не разрастался DOM
            while (logEl.children.length > 200) logEl.removeChild(logEl.firstChild);
            logEl.scrollTop = logEl.scrollHeight;
        };
    }

    // Перетаскивание панели за шапку с запоминанием позиции
    function initDragDrop(panel, headerId, posKey) {
        const header = document.getElementById(headerId);
        if (!header) return;
        let offX = 0;
        let offY = 0;

        const saved = GM_getValue(posKey, null);
        if (saved) {
            panel.style.bottom = 'auto';
            panel.style.right = 'auto';
            panel.style.left = saved.left;
            panel.style.top = saved.top;
        }

        header.addEventListener('mousedown', (e) => {
            if (e.target.closest('button, input, [data-no-drag]')) return;
            const rect = panel.getBoundingClientRect();
            offX = e.clientX - rect.left;
            offY = e.clientY - rect.top;
            panel.style.bottom = 'auto';
            panel.style.right = 'auto';
            panel.style.margin = '0';
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });

        function onMove(e) {
            panel.style.left = (e.clientX - offX) + 'px';
            panel.style.top = (e.clientY - offY) + 'px';
        }

        function onUp() {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            GM_setValue(posKey, { left: panel.style.left, top: panel.style.top });
        }
    }

    // Модальное окно поверх страницы. bodyHTML должен быть уже экранирован.
    function showModal({ color, bodyBg, bodyHTML }) {
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.7);z-index:1000000;display:flex;align-items:center;justify-content:center;';
        const modal = document.createElement('div');
        modal.style.cssText = `background:${bodyBg};border:2px solid ${color};border-radius:12px;padding:24px;max-width:600px;width:90%;max-height:80vh;overflow-y:auto;color:#eee;font-family:sans-serif;`;
        modal.innerHTML = `${bodyHTML}<br>`;
        const closeBtn = document.createElement('button');
        closeBtn.textContent = 'Закрыть';
        closeBtn.style.cssText = `padding:8px 24px;background:${color};color:white;border:none;border-radius:6px;cursor:pointer;font-size:14px;`;
        closeBtn.onclick = () => overlay.remove();
        modal.appendChild(closeBtn);
        overlay.appendChild(modal);
        overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
        document.body.appendChild(overlay);
        return overlay;
    }

    // Карточка вакансии в списке модалки: { title, company, link, reason? }
    function listItemHTML(item, idx, borderColor, bg) {
        const reason = item.reason ? `<br><span style="color:#d29922;">${escapeHtml(item.reason)}</span>` : '';
        return `
            <div style="margin:8px 0;padding:8px;background:${bg};border-radius:6px;border-left:3px solid ${borderColor};">
                <strong>${idx}. ${escapeHtml(item.title)}</strong> <span style="color:#aaa;">(${escapeHtml(item.company || '?')})</span><br>
                <a href="${escapeHtml(safeUrl(item.link))}" target="_blank" rel="noopener" style="color:#58a6ff;word-break:break-all;">${escapeHtml(item.link)}</a>${reason}
            </div>
        `;
    }

    function download(filename, content, mime) {
        const blob = new Blob([content], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function todayStr() {
        return new Date().toISOString().split('T')[0]; // 'YYYY-MM-DD'
    }

    return {
        PROFILE, CAPTCHA_IGNORE_WARNING,
        wait, waitFor, qs, qsa, normText, isVisible, pageText, textWithoutScripts, isRespondedDocument, escapeHtml, safeUrl,
        detectPageType, vacancyIdFromUrl, setNativeValue, realClick, pressEscape, visibleDialogs, closeDialog,
        QUESTION_SELECTORS, isRespondedCard, parseQuestions, answerQuestion, LETTER_SELECTORS, findLetterToggle, findLetterField, findLetterSubmit, attachLetterAfterResponse,
        isCaptchaDetected, getCaptchaDialog, isCaptchaDocument, dismissCaptchaDialog,
        createLogger, initDragDrop, showModal, listItemHTML, download, todayStr,
    };
})();
