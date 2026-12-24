// Выполняется ВНУТРИ вкладки hh.ru (Playwright page.evaluate): fetch с твоими куками, как в hh-vacinfo.
// Ничего не кликает и не отправляет. Нужен загруженный hh-common.js (window.HHCommon).
(function () {
    const H = window.HHCommon;
    const { qs, qsa, normText, vacancyIdFromUrl, isCaptchaDocument, isRespondedCard, parseQuestions, isRespondedDocument } = H;

    const SEL = {
        card: '[data-qa="vacancy-serp__vacancy"]',
        cardTitle: 'a[data-qa="serp-item__title"]',
        title: 'h1[data-qa="vacancy-title"]',
        company: '[data-qa="vacancy-company-name"]',
        salary: '[data-qa="vacancy-salary"]',
        experience: '[data-qa="vacancy-experience"]',
        description: '[data-qa="vacancy-description"]',
        skills: '[data-qa="skills-element"]',
        format: '[data-qa="work-formats-text"], [data-qa="vacancy-view-employment-mode"], [data-qa="common-employment-text"]',
        area: '[data-qa="vacancy-view-location"], [data-qa="vacancy-view-raw-address"]',
        alreadyResponded: '[data-qa="already-responded-text"]',
    };
    const REQ_RE = /требован|requirements?|must[\s-]?have|ожидани/i;
    const text = el => (el ? normText(el.textContent) : '');

    async function load(url) {
        // fetch на другой поддомен (spb.hh.ru → hh.ru) режется CORS — «Failed to fetch»; шлём на хост вкладки
        const u = new URL(url, location.href);
        const base = h => h.split('.').slice(-2).join('.');
        if (u.hostname !== location.hostname && base(u.hostname) === base(location.hostname)) {
            url = location.origin + u.pathname + u.search;
        }
        const res = await fetch(url, { credentials: 'include' });
        if (/\/captcha/i.test(res.url)) return { captcha: true };
        if (!res.ok) return { error: 'HTTP ' + res.status };
        const html = await res.text();
        const doc = new DOMParser().parseFromString(html, 'text/html');
        if (isCaptchaDocument(doc, res.url)) return { captcha: true };
        return { doc, html, url: res.url };
    }

    function requirements(descEl) {
        if (!descEl) return [];
        const sections = new Map();
        let heading = '';
        for (const el of descEl.querySelectorAll('strong, li')) {
            if (el.tagName === 'STRONG') {
                if (!el.closest('li') && normText(el.textContent)) heading = normText(el.textContent);
            } else if (normText(el.textContent)) {
                if (!sections.has(heading)) sections.set(heading, []);
                sections.get(heading).push(normText(el.textContent));
            }
        }
        for (const [h, items] of sections) if (REQ_RE.test(h)) return items;
        return [].concat(...sections.values()).slice(0, 40);
    }

    const EXPERIENCE = { noExperience: 'нет опыта', between1And3: '1–3 года', between3And6: '3–6 лет', moreThan6: 'более 6 лет' };
    const FORMATS = { REMOTE: 'удалённо', HYBRID: 'гибрид', ON_SITE: 'на месте работодателя', FIELD_WORK: 'разъездной' };
    const CURRENCY = { RUR: '₽', RUB: '₽', USD: '$', EUR: '€', KZT: '₸', BYR: 'Br', UZS: "so'm", GEL: '₾' };

    // Текст с переносами между абзацами и пунктами списка (а не всё в одну строку)
    function blockText(el) {
        const clone = el.cloneNode(true);
        const NL = '\n';
        clone.querySelectorAll('br').forEach(b => b.replaceWith(NL));
        clone.querySelectorAll('p, li, div, h1, h2, h3, h4, h5, h6, tr').forEach(b => {
            b.prepend(NL + (b.tagName === 'LI' ? '— ' : ''));
            b.append(NL);
        });
        return clone.textContent.split(NL).map(normText).filter(Boolean).join(NL);
    }

    function initialState(doc) {
        const t = doc.querySelector('#HH-Lux-InitialState');
        if (!t) return {};
        let json = t.textContent;
        if (!json) {  // <template>: текст доступен только через innerHTML, где «&» записан как «&amp;»
            const a = document.createElement('textarea');
            a.innerHTML = t.innerHTML;
            json = a.value;
        }
        try { return JSON.parse(json); } catch (e) { return {}; }
    }

    // Дата hh (строка ISO или {"$": ISO}) -> секунды
    const seconds = t => { const ms = Date.parse((t && t.$) || t || ''); return ms ? ms / 1000 : null; };

    // Данные выдачи: id -> компания, настоящая дата создания, дата публикации (обновляется при поднятии), отклики
    function searchMeta(doc) {
        const out = {};
        for (const v of (initialState(doc).vacancySearchResult || {}).vacancies || []) {
            out[v.vacancyId] = {
                company: (v.company && (v.company.visibleName || v.company.name)) || '',
                area: (v.area && v.area.name) || '',
                created_at: seconds(v.creationTime), published_at: seconds(v.publicationTime),
                responses: v.totalResponsesCount || null,
            };
        }
        return out;
    }

    // {from, to, currencyCode, gross} -> «от 150 000 до 200 000 ₽ за месяц, до вычета налогов» (формат как на сайте)
    function salaryText(c) {
        if (!c || c.noCompensation || (!c.from && !c.to)) return '';
        const n = v => Number(v).toLocaleString('ru-RU').replace(/ /g, ' ');
        const parts = [c.from && 'от ' + n(c.from), c.to && 'до ' + n(c.to)].filter(Boolean).join(' ');
        const cur = CURRENCY[c.currencyCode] || c.currencyCode || '';
        const tax = c.gross === true ? ', до вычета налогов' : c.gross === false ? ', на руки' : '';
        return `${parts} ${cur} за месяц${tax}`;
    }

    window.HHCollect = {
        // Одна страница выдачи -> [{id, url, title, responded, company, area, created_at, published_at, responses}]
        async searchPage(url) {
            const r = await load(url);
            if (r.captcha || r.error) return r;
            return { items: this.cards(r.doc), header: text(qs('[data-qa="vacancies-search-header"]', r.doc)) };
        },

        // Карточки выдачи из документа (загруженного или открытой страницы)
        cards(doc = document) {
            const out = [], seen = new Set(), meta = searchMeta(doc);
            for (const card of qsa(SEL.card, doc)) {
                const a = qs(SEL.cardTitle, card);
                if (!a) continue;
                let abs;
                try { abs = new URL(a.getAttribute('href') || '', location.href); } catch (e) { continue; }
                const id = vacancyIdFromUrl(abs.pathname);
                if (!id || seen.has(id)) continue;
                seen.add(id);
                out.push({ id, url: abs.origin + '/vacancy/' + id, title: text(a), responded: isRespondedCard(card), ...meta[id] });
            }
            return out;
        },

        // Страница вакансии -> поля
        async vacancy(id, url) {
            const r = await load(url);
            if (r.captcha || r.error) return r;
            const doc = r.doc;
            if (isRespondedDocument(doc)) return { responded: true };
            // Надёжнее текста: в данных страницы hh хранит резюме, которыми ты уже откликался на эту вакансию
            const st0 = (initialState(doc).applicantVacancyResponseStatuses || {})[id] || {};
            if ((st0.usedResumeIds || []).length) return { responded: true };
            const desc = qs(SEL.description, doc);
            if (!desc) return { error: 'нет описания в HTML' };
            // Надёжные поля — из встроенного JSON страницы (HH-Lux-InitialState); вёрстка — запасной путь
            const st = initialState(doc);
            const s = (st.applicantVacancyResponseStatuses || {})[id] || {};
            const sv = s.shortVacancy || {};
            const full = (st.vacancyView || {}).vacancyFull || {};
            const tests = s.test && typeof s.test.hasTests === 'boolean' ? s.test.hasTests
                : (m => (m ? m[1] === 'true' : null))(r.html.match(/(?:"|&#34;|&quot;)hasTests(?:"|&#34;|&quot;)\s*:\s*(true|false)/));
            return {
                data: {
                    id, url,
                    title: text(qs(SEL.title, doc)) || sv.name || '',
                    company: text(qs(SEL.company, doc)) || (sv.company && (sv.company.visibleName || sv.company.name)) || '',
                    salary_text: salaryText(sv.compensation) || text(qs(SEL.salary, doc)),
                    experience: EXPERIENCE[sv.workExperience] || text(qs(SEL.experience, doc)),
                    work_format: (sv.workFormats || []).map(f => FORMATS[f] || f).join(', ') ||
                        qsa(SEL.format, doc).map(text).filter(Boolean).join('; '),
                    area: (sv.area && sv.area.name) || text(qs(SEL.area, doc)),
                    skills: qsa(SEL.skills, doc).map(text).filter(Boolean),
                    requirements: requirements(desc),
                    description: blockText(desc),
                    has_tests: tests,
                    created_at: seconds(sv.creationTimeIso),
                    published_at: seconds(sv.publicationTimeIso || (full.vacancy || {}).publicationTimeIso),
                    responses: (full.extraVacancyFields || {}).totalResponsesCount || null,
                },
            };
        },

        // Анкета со страницы отклика (только читаем форму, отклик уходит лишь по кнопке)
        async questions(id) {
            const r = await load(location.origin + '/applicant/vacancy_response?vacancyId=' + id);
            if (r.captcha || r.error) return r;
            if (qs(SEL.alreadyResponded, r.doc)) return { responded: true };
            const qsList = parseQuestions(r.doc);
            return { questions: qsList, status: qsList.length ? 'collected' : 'not_found' };
        },

        // Вошёл ли пользователь
        isLoggedIn() {
            return !!(qs('[data-qa="mainmenu_applicantProfile"], [data-qa="mainmenu_myResumes"], a[href*="/applicant/resumes"]'));
        },
    };
})();
