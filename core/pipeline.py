"""Рабочий поток: сбор вакансий → отклики, плюс разбор чатов. Задачи выполняются по одной."""
import queue
import random
import threading
import time
import traceback
import re
from urllib.parse import parse_qs, urlencode, urlsplit, urlunsplit

from playwright.sync_api import Error as PWError

from . import chats as chat_rules
from . import db, exchange, letter_req
from .browser import Browser
from .config import DATA_DIR, load_letter, load_profile
from .exchange import is_empty

MODE_RU = {"confirm": "жму сам", "auto": "автоматически"}
NDFL = 0.87  # «до вычета налогов» -> на руки


class Stopped(Exception):
    pass


class Worker:
    def __init__(self):
        self.browser = Browser()
        self.jobs: queue.Queue = queue.Queue()
        self.task = None          # что делаем сейчас
        self.progress = ""        # «12/40»
        self.stop_flag = threading.Event()
        self.skip_flag = threading.Event()
        self.waiting_confirm = None  # id вакансии, где ждём твоего нажатия
        self.captcha = False         # стоим на капче — ждём, пока ты её пройдёшь
        self.apply_mode = None       # режим откликов; меняется из дашборда прямо во время работы
        self.confirm_hint = ""       # что сейчас нажать в браузере (жёлтая плашка в дашборде)
        threading.Thread(target=self._loop, daemon=True).start()

    # ---------------- очередь ----------------
    def submit(self, name: str, **kw):
        self.jobs.put((name, kw))

    def stop(self):
        self.stop_flag.set()
        # выкидываем всё, что ещё не началось
        while not self.jobs.empty():
            try:
                self.jobs.get_nowait()
            except queue.Empty:
                break

    def _check(self):
        if self.stop_flag.is_set():
            raise Stopped()

    def _loop(self):
        while True:
            name, kw = self.jobs.get()
            self.stop_flag.clear()
            self.task, self.progress = name, ""
            try:
                getattr(self, "job_" + name)(**kw)
            except Stopped:
                db.log("Остановлено", "warn")
            except Exception as e:  # noqa: BLE001 — рабочий поток не должен умирать
                db.log(f"Ошибка в «{name}»: {e}", "error")
                traceback.print_exc()
            finally:
                self.task, self.progress, self.waiting_confirm, self.captcha = None, "", None, False

    def state(self):
        return {"task": self.task, "progress": self.progress, "browser_open": self.browser.is_open, "captcha": self.captcha, "confirm_hint": self.confirm_hint if self.waiting_confirm else "",
                "waiting_confirm": self.waiting_confirm, "queued": self.jobs.qsize()}

    # ============================================================
    #  ЗАДАЧИ
    # ============================================================
    def job_open_browser(self):
        p = load_profile()
        self.browser.open(p["search"].get("host", "hh.ru"))
        db.log("Браузер открыт. Войди в hh.ru в этом окне (один раз — профиль сохранится)", "success")

    def job_collect(self, url: str, pages: int = 10):
        """Сбор по ссылке поиска hh: выдача → страницы новых вакансий → вопросы анкеты."""
        s = load_profile()["search"]
        self.browser.host = urlsplit(url).hostname or s.get("host", "hh.ru")
        self.browser.ensure_hh()
        if not self.browser.logged_in():
            db.log("Похоже, ты не вошёл в hh — сбор пойдёт, но анкеты и отклики будут недоступны", "warn")
        delay = s.get("step_delay_ms", 1500) / 1000
        known = db.known_ids()
        found = self._read_search(url, int(pages or 10), delay)
        if found is None:
            return

        # Даты и число откликов есть уже в выдаче: история и метки обновляются и у вакансий, собранных раньше
        db.see_vacancies([{**it, "company": it.get("company"), "description": None} for it in found.values()])
        if found and not any(it.get("created_at") for it in found.values()):
            db.log("⚠ В выдаче не нашлось дат создания — метки «новая / поднятая / давно» не обновятся", "warn")
        new = [it for it in found.values() if it["id"] not in known and not it["responded"]]
        for it in found.values():
            if it["responded"] and it["id"] not in known:
                self._save_responded(it)
        responded = sum(1 for it in found.values() if it["responded"])
        db.log(f"Всего в выдаче {len(found)}: с пометкой «вы откликались» {responded} (их страницы не загружаю), "
               f"уже есть в базе {len(found) - responded - len(new)}, новых {len(new)} — загружаю их страницы", "step")

        count = {"added": 0, "responded": 0, "failed": 0}  # отклик проверяется и на странице вакансии — второй слой
        for i, it in enumerate(new, 1):
            self._check()
            self.progress = f"Сбор: загружаю вакансию {i} из {len(new)} — {it['title'][:70]}"
            res = self._collect_one(it, delay)
            count[res] += 1
            if res == "added":
                self.browser.wait(delay)
        db.log(f"Сбор закончен: во «Все вакансии» +{count['added']}; оказались с откликом (видно на странице вакансии) "
               f"{count['responded']}" + (f"; не загрузились {count['failed']}" if count["failed"] else ""), "success")
        if count["responded"] and not responded:
            # На карточках выдачи пометки не нашлось, а на страницах вакансий отклик есть — hh поменял разметку карточек
            db.log(f"⚠ На карточках выдачи пометка отклика не распознаётся (0), а на страницах вакансий нашлось {count['responded']}. "
                   "Это лишние запросы к hh — пришли HTML карточки вакансии с откликом, поправлю распознавание", "warn")

    def _call_hh(self, js, arg, url):
        """Фоновый запрос к hh. Капча — пауза, пока ты её не пройдёшь, и тот же запрос ещё раз."""
        while (r := self.browser.call(js, arg)).get("captcha"):
            self.captcha_pause(url)
            self.browser.ensure_hh()
        return r

    def _read_search(self, url, pages, delay):
        """Страницы выдачи -> {id: карточка}. None — выдача не открылась (причина уже в журнале)."""
        found: dict[str, dict] = {}
        start = int(parse_qs(urlsplit(url).query).get("page", ["0"])[0] or 0)
        for page in range(start, start + pages):
            self._check()
            self.progress = f"Сбор: читаю выдачу, страница {page + 1} из {start + pages}"
            page_url = _with_page(url, page)
            r = self._call_hh("u => HHCollect.searchPage(u)", page_url, page_url)
            if r.get("error"):
                db.log(f"Выдача стр. {page + 1}: {r['error']}", "warn")
            items = r.get("items") or []
            if page == start and r.get("header"):
                db.log(r["header"], "step")  # «Найдено 17 вакансий «...»»
            if not items and page == start:
                # Первая же страница пустая в HTML — один раз читаем отрисованную выдачу в браузере
                items = self._live_search(page_url)
                if items is None:
                    return None
            fresh = [it for it in items if it["id"] not in found]
            found.update((it["id"], {**it, "query": url[:200]}) for it in fresh)
            db.log(f"Выдача стр. {page + 1}: {len(items)} вакансий")
            if not fresh:  # пустая страница или hh повторил последнюю — дальше выдачи нет
                break
            self.browser.wait(delay)
        return found

    @staticmethod
    def _save_responded(it):
        db.upsert_vacancy({"id": it["id"], "url": it["url"], "title": it["title"], "status": "responded_before",
                           "collected_at": time.time()})

    def _collect_one(self, it, delay) -> str:
        """Страница вакансии и её анкета -> в базу. Возвращает added / responded / failed."""
        r = self._call_hh("([id, u]) => HHCollect.vacancy(id, u)", [it["id"], it["url"]], it["url"])
        if r.get("responded"):
            self._save_responded(it)
            return "responded"
        if not r.get("data"):
            db.log(f"  {it['title']}: {r.get('error')}", "warn")
            return "failed"
        v = r["data"]
        fresh = {k: v.pop(k, None) or it.get(k) for k in ("created_at", "published_at", "responses")}
        full = v.get("description") or ""
        v["letter_hint"] = letter_req.detect(full)  # «напишите в письме слово …» часто в самом конце
        v["description"] = full[:db.DESC_MAX]
        if v["letter_hint"]:
            db.log(f"  ✉ {v.get('title')}: требование к письму — {v['letter_hint'][:120]}", "warn")
        v["salary_from_net"], v["salary_to_net"] = parse_salary(v.get("salary_text"))
        v.update({"search_query": it["query"], "collected_at": time.time(), "title": v["title"] or it["title"]})
        # Анкету берём сразу, чтобы видеть простые вакансии и выгружать вопросы для нейронки
        if v.get("has_tests") is not False:
            self.browser.wait(delay)
            questions, state = self._fetch_questions(v)
            if state == "responded":
                v["status"] = "responded_before"
            v["questions"], v["questions_status"] = _from_bank(questions) or None, state
        if v.get("status") != "responded_before":
            v["status"], v["apply_note"] = exchange.readiness(v)
        db.upsert_vacancy(v)
        db.see_vacancies([{**v, **fresh}])
        return "responded" if v["status"] == "responded_before" else "added"

    def _live_search(self, url):
        tab = self.browser.new_tab()
        try:
            self.browser.goto(url, tab)
            tab.wait_for_timeout(3000)
            if "captcha" in tab.url:
                db.log("Капча на выдаче — пройди её в окне браузера и запусти сбор снова", "error")
                return None
            items = self.browser.call("() => HHCollect.cards(document)", page=tab)
            if not items:
                title = tab.title()
                db.log(f"На странице выдачи нет карточек вакансий (заголовок: «{title}», адрес: {tab.url}). "
                       "Проверь ссылку и что hh открывается в окне браузера", "error")
            return items
        finally:
            tab.close()

    def captcha_pause(self, url: str | None = None, timeout_min: int = 30):
        """Капча: стоп, крупно «ПРОЙДИТЕ КАПЧУ В БРАУЗЕРЕ», окно браузера вперёд. Ждём, пока ты её пройдёшь, и продолжаем.
        Капчу проходишь ты сам — программа её не решает."""
        self.captcha = True
        banner = "!" * 60
        print("\n" + banner + "\n!!!   ПРОЙДИТЕ КАПЧУ В БРАУЗЕРЕ   !!!\n!!!   работа на паузе, после капчи продолжу сама\n"
              + banner + "\n", flush=True)
        db.log("⛔ ПРОЙДИТЕ КАПЧУ В БРАУЗЕРЕ — работа на паузе, после капчи продолжу сама (или «Стоп»)", "error")
        page = self.browser.page
        try:
            if url:  # капча пришла на фоновый запрос — открываем эту страницу, чтобы hh показал капчу в окне
                self.browser.goto(url)
            self.browser.show()
        except PWError:
            pass
        end, clean = time.time() + timeout_min * 60, 0
        try:
            while time.time() < end:
                self._check()
                try:
                    page.wait_for_timeout(2000)
                    on_captcha = "captcha" in (page.url or "") or page.evaluate(
                        "() => !!(window.HHCommon && HHCommon.isCaptchaDetected())")
                except PWError:  # страница перезагружается после капчи
                    on_captcha = True
                clean = 0 if on_captcha else clean + 1
                if clean >= 2:  # две проверки подряд без капчи
                    db.log("Капча пройдена — продолжаю", "success")
                    self.browser.wait(3)
                    return
            db.log("Капчу так и не прошли за 30 минут — останавливаюсь", "error")
            raise Stopped()
        finally:
            self.captcha = False

    def _pause_on_captcha(self, url):
        """Открытая страница показала капчу — ждём, пока ты её пройдёшь."""
        if "captcha" in self.browser.page.url or self.browser.call("() => HHCommon.isCaptchaDetected()"):
            self.captcha_pause(url)

    # ---------------- чаты ----------------
    def job_chats(self, close: bool = False, limit: int = 500):
        """Читает непрочитанные чаты и раскладывает: отказы/автоответы — закрыть, приглашения/вопросы — оставить.
        close=False — только показать (ничего не открывает); close=True — открыть отказы и автоответы,
        чтобы они стали прочитанными. Приглашения, вопросы и непонятное не трогаем никогда."""
        self.browser.ensure_hh()
        page = self.browser.page
        chat_url = f"https://{self.browser.host}/chat"
        self.browser.goto(chat_url)
        for _ in range(30):  # ждём, пока отрисуется список
            self._check()
            self._pause_on_captcha(chat_url)
            if self.browser.call("() => HHChats.ready()"):
                break
            page.wait_for_timeout(500)
        else:
            db.log("Список чатов не загрузился — проверь, что ты вошёл в hh", "error")
            return
        if self.browser.call("() => HHChats.onlyUnread()"):
            db.log("Включил фильтр «Только непрочитанные»")
            page.wait_for_timeout(2500)

        # Список виртуальный — прокручиваем и собираем все строки
        found: dict[str, dict] = {}
        self.browser.call("() => HHChats.scroll(true)")
        page.wait_for_timeout(800)
        idle = 0
        while len(found) < limit:
            self._check()
            before = len(found)
            for c in self.browser.call("() => HHChats.cells()"):
                found.setdefault(c["id"], c)
            self.progress = f"Чаты: читаю список, прочитано {len(found)}"
            if self.browser.call("() => HHChats.scroll()").get("atEnd"):
                idle += 1
            idle = idle + 1 if len(found) == before else 0
            if idle >= 3:
                break
            page.wait_for_timeout(700)

        unread = [c for c in found.values() if c["unread"]]
        groups: dict[str, list] = {}
        for c in unread:
            c["kind"], c["reason"] = chat_rules.classify(c["message"], c["color"], c["own"])
            db.chat_save(c)
            groups.setdefault(c["kind"], []).append(c)
        # Список перечитан целиком — переписываем вкладку «Чаты»: чего на hh среди непрочитанных уже нет, убираем.
        # Если упёрлись в limit, список неполный — тогда ничего не удаляем.
        if len(found) < limit:
            gone = db.chats_keep_only(c["id"] for c in unread)
            if gone:
                db.log(f"Чаты: убрал {gone} старых — на hh они уже прочитаны или удалены")
        to_close = [c for c in unread if c["kind"] in chat_rules.CLOSE_KINDS]
        keep = [c for c in unread if c["kind"] in chat_rules.WAIT_KINDS]
        db.log(f"Чатов в списке {len(found)}, непрочитанных {len(unread)}: закрыть {len(to_close)} "
               f"(отказы {len(groups.get('reject', []))}, автоответы {len(groups.get('auto', []))}), "
               f"оставить тебе {len(keep)} (приглашения {len(groups.get('invite', []))}, вопросы "
               f"{len(groups.get('question', []))}, непонятно {len(groups.get('unknown', []))})", "step")
        for c in keep:
            db.log(f"  📩 {c['company']}: {chat_rules.KIND_RU[c['kind']]} — «{c['message'][:90]}»", "success")
        if not close:
            db.log("Режим «только показать»: ничего не открывал. Проверь список во вкладке «Чаты» и жми «Закрыть отказы».")
            return

        for n, c in enumerate(to_close, 1):
            self._check()
            self.progress = f"Чаты: закрываю {n} из {len(to_close)} — {c['company'][:50]}"
            url = f"https://{self.browser.host}/chat/{c['id']}"
            self.browser.goto(url)  # открытие чата помечает его прочитанным
            page.wait_for_timeout(1500)
            self._pause_on_captcha(url)
            db.chat_closed(c["id"])
            db.log(f"  ✓ {c['company']}: {chat_rules.KIND_RU[c['kind']]} — прочитано")
            self.browser.wait(random.uniform(2, 5))
        self.browser.goto(chat_url)
        db.log(f"Чаты разобраны: закрыто {len(to_close)}, оставлено тебе {len(keep)}", "success")

    def job_chat_read(self, ids=None):
        """Открывает чаты «ждут тебя» и читает переписку и варианты ответа — для окна ответа во вкладке «Чаты».
        Открытый чат hh помечает прочитанным; ничего не пишем и не отправляем."""
        self.browser.ensure_hh()
        page = self.browser.page
        want = set(map(str, ids or []))
        chats = db.chats_list()
        todo = [c for c in chats if c["id"] in want] if want else \
            [c for c in chats if c["kind"] in chat_rules.WAIT_KINDS and not c.get("closed_at")]
        if not todo:
            db.log("Чаты: нечего читать — сначала «Проверить чаты»", "warn")
            return
        for n, c in enumerate(todo, 1):
            self._check()
            self.progress = f"Чаты: читаю переписку {n} из {len(todo)} — {(c.get('company') or '')[:50]}"
            self._open_chat(c["id"])
            page.wait_for_timeout(800)
            t = self.browser.call("() => HHChats.thread()")
            if not t.get("messages"):  # разметка hh изменилась — страница нужна, чтобы поправить разбор
                self._save_debug(f"chat_{c['id']}.html", page.content())
            msgs = t.get("messages") or ([{"me": False, "text": t["raw"]}] if t.get("raw") else [])
            if not msgs and c.get("message"):
                msgs = [{"me": False, "text": c["message"]}]
            db.chat_thread(c["id"], msgs, t.get("options") or [])
            db.log(f"  💬 {c.get('company')}: сообщений {len(msgs)}"
                   + (f", варианты ответа: {', '.join(t['options'][:5])}" if t.get("options") else ""))
            self.browser.wait(random.uniform(1.5, 3.5))
        self.browser.goto(f"https://{self.browser.host}/chat")
        db.log(f"Чаты: переписка прочитана — {len(todo)}. Дальше «Скачать для ответов» или впиши ответ сам", "success")

    def _open_chat(self, chat_id, to_write=False):
        """Открывает чат и ждёт переписку, а для отправки — ещё и поле ввода -> ok / noinput / fail."""
        page = self.browser.page
        url = f"https://{self.browser.host}/chat/{chat_id}"
        self.browser.goto(url)
        for _ in range(20):
            self._check()
            self._pause_on_captcha(url)
            if self.browser.call("() => HHChats.threadReady()") and (
                    not to_write or self.browser.call("() => HHChats.inputReady()")):
                return "ok"
            page.wait_for_timeout(500)
        # переписка есть, а поля ввода нет — работодатель закрыл ответы в этом чате
        return "noinput" if to_write and self.browser.call("() => HHChats.threadReady()") else "fail"

    def _wait_js(self, expr, arg=None, sec=8.0):
        page = self.browser.page
        for _ in range(int(sec * 2)):
            self._check()
            if self.browser.call(expr, arg):
                return True
            page.wait_for_timeout(500)
        return False

    def job_chat_send(self, ids=None):
        """Отправляет в чаты hh сохранённые черновики: сначала вариант ответа (кнопка в чате), потом текст.
        Каждое сообщение проверяем по ленте: отправленным считаем только то, что появилось как твоё."""
        self.browser.ensure_hh()
        page = self.browser.page
        want = set(map(str, ids or []))
        todo = [c for c in db.chats_list() if (not want or c["id"] in want) and not c.get("sent_at")
                and ((c.get("reply") or "").strip() or (c.get("reply_option") or "").strip())]
        if not todo:
            db.log("Чаты: нечего отправлять — впиши ответ и нажми «Сохранить»", "warn")
            return
        db.log(f"Чаты: отправляю ответы — {len(todo)}", "step")
        sent = failed = 0
        for n, c in enumerate(todo, 1):
            self._check()
            who = (c.get("company") or "")[:50]
            self.progress = f"Чаты: отправляю {n} из {len(todo)} — {who}"
            text, opt = (c.get("reply") or "").strip(), (c.get("reply_option") or "").strip()
            opened = self._open_chat(c["id"], to_write=True)
            if opened != "ok":
                db.log(f"  ✕ {who}: " + ("hh не даёт писать в этот чат: работодатель закрыл ответы. "
                                         "Если там ссылка на интервью или анкету, пройди её сам" if opened == "noinput"
                                         else "чат не открылся"), "error")
                failed += 1
                continue
            page.wait_for_timeout(800)
            done = []
            if opt:
                if self.browser.call("t => HHChats.pickOption(t)", opt) and \
                        self._wait_js("t => HHChats.sentLike(t)", opt):
                    done.append(f"вариант «{opt}»")
                else:
                    db.log(f"  ✕ {who}: варианта «{opt}» нет в чате или он не ушёл — текст не отправляю", "error")
                    failed += 1
                    continue
                page.wait_for_timeout(1200)
            if text:
                box = page.locator('[data-qa="chatik-message-input"] textarea').first
                box.click()
                box.fill(text)
                page.wait_for_timeout(500)
                if not self.browser.call("() => HHChats.clickSend()"):
                    box.press("Enter")
                if self._wait_js("t => HHChats.sentLike(t)", text, 10):
                    done.append("текст")
                else:
                    db.log(f"  ✕ {who}: текст не появился в чате — проверь чат вручную", "error")
                    failed += 1
                    if done:  # вариант уже ушёл — его не повторяем
                        db.chat_reply(c["id"], text, "", c.get("reply_by") or "")
                    continue
            db.chat_sent(c["id"], "\n".join(x for x in (opt, text) if x))
            sent += 1
            db.log(f"  ✓ {who}: отправлено — {', '.join(done)}", "success")
            self.browser.wait(random.uniform(2, 4))
        self.browser.goto(f"https://{self.browser.host}/chat")
        db.log(f"Чаты: отправлено {sent}" + (f", не вышло {failed}" if failed else ""), "success" if not failed else "warn")

    def _fetch_questions(self, v):
        """Анкета фоновым fetch страницы отклика (ничего не открывает и не отправляет).
        Если в HTML анкеты не видно — она соберётся при отклике."""
        r = self._call_hh("id => HHCollect.questions(id)", v["id"],
                          f"https://{self.browser.host}/applicant/vacancy_response?vacancyId={v['id']}")
        if r.get("responded"):
            return [], "responded"
        if r.get("status") == "collected" or v.get("has_tests") is False:
            return r.get("questions") or [], r.get("status") or "none"
        return [], "not_found" if v.get("has_tests") else "none"

    # ---------------- отклик ----------------
    def job_apply(self, ids, mode=None, quick=False, any_letter=False):
        """Отклики по списку.
        quick — быстрый отклик (без формы) жмём сами и в режиме «автоматически»;
        any_letter — письмо уходит, даже если не выполняет требование работодателя (кандидат предупреждён)."""
        ap = {**load_profile()["apply"]}
        if quick:
            ap["quick_in_auto"] = True
        self.apply_mode = mode if mode in MODE_RU else ap.get("mode", "confirm")
        db.log(f"Отклики: {len(ids)} шт., режим «{MODE_RU.get(self.apply_mode, self.apply_mode)}» "
               "(режим можно менять на ходу)", "step")
        self.browser.ensure_hh()
        for n, vid in enumerate(ids, 1):
            self._check()
            mode = self.apply_mode  # берём актуальный режим перед каждой вакансией
            if db.applied_today() >= ap.get("daily_limit", 100):
                db.log("Дневной лимит откликов исчерпан", "warn")
                return
            v = db.get_vacancy(vid)
            if not v or v["status"] in db.SENT_STATUSES or v.get("struck"):
                continue
            self.progress = f"Отклик {n} из {len(ids)} — {(v.get('title') or '')[:60]} ({(v.get('company') or '')[:40]})"
            db.log(f"Отклик: {v['title']} — {v['company']}", "step")
            status, note = exchange.readiness(v, any_letter)
            if status != "ready":
                # Без ответов или без кодового слова отклик не уйдёт / его отсеют — сначала дозаполнить
                db.update_vacancy(vid, status=status, apply_note=note)
                db.log(f"  Пропущено: {note}", "warn")
                continue
            if exchange.letter_state(v) in ("default", "incomplete"):
                which = "письмом по умолчанию" if exchange.letter_state(v) == "default" else "твоим письмом"
                db.log(f"  Отправляю с {which}: требование к письму не выполнено", "warn")
            result = self._apply_one(v, mode, ap)
            for _ in range(3):  # капча — ждём, пока пройдёшь, и повторяем эту же вакансию
                if result.get("status") != "captcha":
                    break
                self.captcha_pause()
                result = self._apply_one(v, mode, ap)
            st, reason = result.get("status"), result.get("reason", "")
            if st == "sent":
                db.update_vacancy(vid, status="applied", applied_at=time.time(), apply_note=reason)
                self._remember_answers(v)
                db.log(f"  ✓ {reason}", "success")
            elif st == "responded_before":
                db.update_vacancy(vid, status="responded_before", apply_note=reason)
                db.log(f"  {reason}")
            elif st == "needs_answers":
                merged = _merge_questions(v.get("questions") or [], result.get("newQuestions") or [])
                db.update_vacancy(vid, status="needs_answers", questions=merged, questions_status="collected", apply_note=reason)
                db.log(f"  Новые вопросы на странице — ответь на них в карточке вакансии: {reason}", "warn")
            elif st == "captcha":
                db.log("  Капча повторяется — останавливаюсь. Пройди её в браузере и запусти отклики снова", "error")
                return
            elif st == "quick_skip":
                db.update_vacancy(vid, apply_note=reason)
                db.log(f"  ⏭ {reason}", "warn")
            elif st == "skipped":
                db.update_vacancy(vid, apply_note="пропущено тобой")
                db.log("  Пропущено")
            else:
                db.update_vacancy(vid, status="failed", apply_note=reason)
                db.log(f"  ✗ {reason}", "error")
            # Случайная пауза между откликами: частые однотипные действия — главный повод для капчи
            lo, hi = ap.get("pause_between_s", [8, 20]) if mode == "auto" else (1, 2)
            pause = random.uniform(lo, hi)
            self.progress = f"Отклики: готово {n} из {len(ids)} · пауза {pause:.0f} с перед следующим"
            self.browser.wait(pause)

    def _apply_one(self, v, mode, ap):
        page = self.browser.page
        self.browser.goto(f"https://{self.browser.host}/applicant/vacancy_response?vacancyId={v['id']}")
        payload = {"answers": [{"question": q["question"], "answer": q.get("answer")} for q in (v.get("questions") or [])],
                   "letter": v.get("letter") or load_letter(), "mode": mode,
                   "submitDelayMs": int(ap.get("submit_delay_s", 5) * 1000),
                   "quickInAuto": bool(ap.get("quick_in_auto", False))}
        result = {"status": "failed", "reason": "не начали"}
        clicked = False  # в этом заходе мы сами жали «Откликнуться» (страница после клика перезагрузилась)
        for _ in range(4):
            try:
                result = self.browser.call("p => HHApply.run(p)", payload)
            except PWError as e:  # клик увёл на другую страницу посреди evaluate
                if "context was destroyed" not in str(e) and "navigation" not in str(e).lower():
                    raise
                result = {"status": "navigating"}
            if result.get("status") != "navigating":
                break
            clicked = True
            page.wait_for_load_state("domcontentloaded")
            page.wait_for_timeout(1500)
        if clicked and result.get("status") == "responded_before":
            # «Резюме доставлено» увидели уже после перезагрузки — это НАШ быстрый отклик, а не старый
            result = {**result, "status": "sent", "reason": "Быстрый отклик (резюме доставлено)"}
        elif result.get("status") == "responded_before" and v.get("status") not in db.SENT_STATUSES:
            # При сборе отклика не было, а теперь есть: hh отправил резюме сразу при открытии страницы отклика
            result = {**result, "status": "sent",
                      "reason": "Быстрый отклик: hh отправил резюме сразу" + result.get("reason", "").replace("Отклик есть", "")}
        if result.get("snapshot"):
            self._save_snapshot(v, result["snapshot"])
        for line in result.get("logs", [])[-6:]:
            print("   ", line)
        timeout = ap.get("confirm_timeout_s", 600)
        if result.get("status") == "quick_wait":
            q = self._wait_quick(v, payload["letter"], timeout)
            if q.get("status") != "navigating":
                return q
            # После «Откликнуться» открылась обычная форма — заполняем её как всегда, «Отправить» жмёшь ты
            for _ in range(3):
                try:
                    result = self.browser.call("p => HHApply.run(p)", payload)
                    break
                except PWError:
                    page.wait_for_load_state("domcontentloaded")
        if result.get("status") == "ready":
            res = self._wait_user_submit(v, timeout)
            if res.get("status") == "sent" and result.get("letter") == "none":
                # В форме не было поля для письма — прикладываем после отклика (отправляешь ты)
                res["reason"] = f"{res.get('reason', 'Отправлено')} · {self._letter_step(v, payload['letter'], timeout)}"
            return res
        return result

    def _wait_quick(self, v, letter, timeout):
        """Быстрый отклик в режиме «жму сам»: ждём твоего нажатия «Откликнуться», потом готовим письмо."""
        self.waiting_confirm = v["id"]
        self.skip_flag.clear()
        self.confirm_hint = "Быстрый отклик: нажми «Откликнуться» в браузере (подсвечена) — письмо вставлю сразу после"
        self.progress += " · жду «Откликнуться»"
        db.log("  Быстрый отклик — нажми «Откликнуться» в браузере (письмо вставлю сразу после)", "step")
        page = self.browser.page
        end = time.time() + timeout
        try:
            while time.time() < end:
                self._check()
                if self.skip_flag.is_set():
                    return {"status": "skipped"}
                page.wait_for_timeout(1000)
                try:
                    st = page.evaluate("() => window.HHApply ? HHApply.pageState() : null")
                except PWError:
                    page.wait_for_load_state("domcontentloaded")
                    continue
                if st == "captcha":
                    return {"status": "captcha"}
                if st in ("responded", "delivered", "form"):
                    break
            else:
                return {"status": "failed", "reason": "Не дождался нажатия «Откликнуться»"}
        finally:
            self.waiting_confirm = None
        if st == "form":  # после нажатия открылась обычная форма — дальше как всегда
            return {"status": "navigating"}
        return {"status": "sent", "reason": f"Быстрый отклик (нажал ты) · {self._letter_step(v, letter, timeout)}"}

    @staticmethod
    def _save_debug(name, html):
        d = DATA_DIR / "debug"
        d.mkdir(parents=True, exist_ok=True)
        (d / name).write_text(html, encoding="utf-8")
        db.log(f"  Страница сохранена для разбора: data/debug/{name}")

    def _save_snapshot(self, v, html):
        """HTML страницы, где письмо не приложилось — чтобы поправить поиск кнопки/поля под новую вёрстку hh."""
        self._save_debug(f"letter_{v['id']}.html", html or "")

    def _letter_step(self, v, letter, timeout):
        """Письмо после отклика: открыть поле, вставить текст, ждать, пока ты нажмёшь «Отправить». -> итог для пометки."""
        page = self.browser.page
        page.wait_for_timeout(1500)
        r = {}
        for _ in range(3):
            try:
                r = self.browser.call("l => HHApply.prepareLetter(l)", letter)
                break
            except PWError:
                page.wait_for_load_state("domcontentloaded")
        if r.get("status") != "letter_ready":
            try:
                self._save_snapshot(v, self.browser.call("() => HHApply.letterSnapshot()"))
            except Exception:
                pass
            db.log(f"  ⚠ {v['title']}: не нашёл, куда приложить письмо — добавь вручную (текст в буфере обмена)", "warn")
            return "⚠ письмо не приложено"
        self.waiting_confirm = v["id"]
        self.skip_flag.clear()
        self.confirm_hint = "Письмо вставлено — проверь и нажми «Отправить» под письмом (подсвечена)"
        db.log("  Письмо вставлено — нажми «Отправить» под письмом", "step")
        end = time.time() + timeout
        try:
            while time.time() < end:
                self._check()
                if self.skip_flag.is_set():
                    return "письмо не отправлено (пропущено)"
                page.wait_for_timeout(1000)
                try:
                    if not page.evaluate("() => window.HHApply ? HHApply.letterPending() : false"):
                        return "письмо отправлено"
                except PWError:
                    page.wait_for_load_state("domcontentloaded")
            return "⚠ письмо не отправлено (не дождался)"
        finally:
            self.waiting_confirm = None

    def _wait_user_submit(self, v, timeout):
        """Режим confirm: всё заполнено, ждём, пока ты сам нажмёшь «Откликнуться» в браузере."""
        self.waiting_confirm = v["id"]
        self.confirm_hint = "Всё заполнено — проверь анкету и письмо в браузере и нажми «Откликнуться» (подсвечена)"
        self.progress += " · всё заполнено, жду твоего нажатия «Откликнуться» в браузере"
        self.skip_flag.clear()
        db.log("  Всё заполнено — проверь и нажми «Откликнуться» в браузере (или «Пропустить» в дашборде)", "step")
        page = self.browser.page
        start_url = page.url
        end = time.time() + timeout
        try:
            while time.time() < end:
                self._check()
                if self.skip_flag.is_set():
                    return {"status": "skipped"}
                if self.apply_mode == "auto":  # переключили на «автоматически», пока ждали — жмём сами
                    db.log("  Режим «автоматически» — нажимаю «Откликнуться» сам")
                    try:
                        return self.browser.call("() => HHApply.submitNow()")
                    except PWError:  # после отправки страница перезагрузилась
                        page.wait_for_load_state("domcontentloaded")
                        return {"status": "sent", "reason": "Отправлено автоматически"}
                page.wait_for_timeout(1000)
                try:
                    if page.url != start_url and "vacancy_response" not in page.url:
                        return {"status": "sent", "reason": "Отправлено тобой"}
                    st = page.evaluate("() => window.HHApply ? HHApply.pageState() : null")
                    if st in ("responded", "delivered"):
                        return {"status": "sent", "reason": "Отправлено тобой"}
                    if st == "captcha":
                        return {"status": "captcha"}
                except PWError:
                    page.wait_for_load_state("domcontentloaded")
            return {"status": "failed", "reason": "Не дождался нажатия"}
        finally:
            self.waiting_confirm = None

    @staticmethod
    def _remember_answers(v):
        for q in v.get("questions") or []:
            if not is_empty(q.get("answer")):
                db.bank_put(q["question"], q.get("type", ""), q.get("options"), q["answer"], q.get("answer_source", "отклик"))


def _with_page(url: str, page: int) -> str:
    parts = urlsplit(url)
    q = {k: v for k, v in parse_qs(parts.query, keep_blank_values=True).items() if k not in ("page", "search_session_id")}
    # hh отдаёт в HTML только первые 20 карточек, остальные догружает скриптом — поэтому листаем по 20
    q["items_on_page"] = ["20"]
    q["page"] = [str(page)]
    return urlunsplit(parts._replace(query=urlencode(q, doseq=True)))


def _from_bank(questions):
    """Подставляет ответы, которые ты уже давал на такие же вопросы."""
    for q in questions or []:
        if is_empty(q.get("answer")):
            saved = db.bank_get(q["question"], q.get("type", ""), q.get("options"))
            if saved is not None:
                q["answer"], q["answer_source"] = saved, "банк"
    return questions


def parse_salary(text: str):
    """'от 150 000 до 200 000 ₽ за месяц, до вычета налогов' -> (130500, 174000) на руки. Не рубли -> (None, None)."""
    if not text:
        return None, None
    t = text.replace("\u202f", " ").replace("\xa0", " ").lower()
    if "₽" not in t and "руб" not in t or "в час" in t or "за смену" in t:
        return None, None
    k = NDFL if "до вычета" in t else 1.0
    num = lambda m: int(m.group(1).replace(" ", "")) if m else None
    lo, hi = num(re.search(r"от\s*(\d[\d ]*\d)", t)), num(re.search(r"до\s*(\d[\d ]*\d)", t))
    if lo is None and hi is None:
        nums = re.findall(r"\d[\d ]{2,}\d", t)
        if not nums:
            return None, None
        lo = hi = int(nums[0].replace(" ", ""))
    return (int(lo * k) if lo else None), (int(hi * k) if hi else None)


def _merge_questions(old, new):
    """Вопросы со страницы отклика: ответы — из прежней анкеты, а чего там нет — из банка."""
    known = {q["question"]: q for q in old}
    for q in new:
        prev = known.get(q["question"])
        if prev and not is_empty(prev.get("answer")):
            q.update({k: prev[k] for k in ("answer", "answer_source") if k in prev})
    return _from_bank(new)
