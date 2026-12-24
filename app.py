"""HH AutoApply v2 — локальный дашборд: http://localhost:8770

Флоу: собрать вакансии → вычеркнуть лишнее → откликнуться на видимые в списке или отобрать с нейронкой
«Топ вакансий», получить ответы на анкеты и откликнуться на него. Плюс «Чаты»."""
import json
import mimetypes
import os
import re
import sys
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

sys.path.insert(0, str(Path(__file__).parent))
for _s in (sys.stdout, sys.stderr):  # консоль Windows (cp1251) не должна падать на ₽ и ✓
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
from core import chat_reply, db, exchange, freshness, letter_req, top  # noqa: E402
from core.config import load_letter, load_profile, own_letter, ROOT, save_letter  # noqa: E402
from core.pipeline import MODE_RU, Worker  # noqa: E402

PORT = int(os.environ.get("PORT") or 8770)
WEB = ROOT / "web"
mimetypes.add_type("text/javascript", ".js")  # в реестре Windows бывает text/plain — модули JS с ним не загружаются
JOBS = ("open_browser", "collect", "apply", "chats", "chat_read", "chat_send")  # задачи рабочего потока, которые можно запустить из дашборда
HOSTS = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}
worker = Worker()


def _startup():
    db.seed_seen()  # старые вакансии — в историю, чтобы узнавать пересозданные
    top.move_strikes_to_db()
    db.clear_template_letters(load_letter())  # старые копии общего шаблона в вакансиях — правки письма до них не дойдут
    n = db.backfill_letter_hints(letter_req.detect, load_letter())
    if n:
        db.log(f"Пересчитаны отметки ✉ требования к письму: изменено {n}", "info")
    # Статус каждой открытой вакансии считается по одному правилу (старые new / shortlist / hidden тоже)
    for v in db.list_vacancies():
        if v["status"] in ("applied", "failed"):
            continue
        st, note = exchange.readiness(v)
        if (st, note) != (v["status"], v.get("apply_note")):
            db.update_vacancy(v["id"], status=st, apply_note=note)


_startup()

# Поля для списка (без длинных текстов)
LIST_FIELDS = ["id", "url", "title", "company", "salary_text", "experience", "work_format", "area", "skills",
               "status", "has_tests", "apply_note", "llm_summary", "applied_at", "collected_at", "letter_hint", "struck"]


def list_row(v: dict, fresh: dict) -> dict:
    qs = v.get("questions") or []
    status, _ = exchange.readiness(v)
    return {**{k: v.get(k) for k in LIST_FIELDS},
            **fresh,  # метка «новая / поднятая / пересозданная / давно» и даты к ней
            "q_count": len(qs),
            "q_missing": len(exchange.missing_answers(v)),
            "letter_state": exchange.letter_state(v),
            "can_apply": status == "ready"}


def _texts(b) -> list[str]:
    return [t for t in b.get("texts") or [] if isinstance(t, str) and t.strip()]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _json(self, data, code=200):
        body = json.dumps(data, ensure_ascii=False, default=str).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _file(self, file: Path, ctype: str, download: bool = False):
        body = file.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        if download:
            self.send_header("Content-Disposition", f'attachment; filename="{file.name}"')
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def _foreign(self) -> bool:
        """Запрос не от дашборда: чужой сайт, открытый в браузере, не должен читать базу и запускать отклики.
        У агента и curl заголовка Origin нет — им можно."""
        origin = self.headers.get("Origin")
        if self.headers.get("Host") in HOSTS and (origin is None or origin.removeprefix("http://") in HOSTS):
            return False
        self._json({"error": "Запрос с чужого сайта отклонён"}, 403)
        return True

    def do_GET(self):
        if self._foreign():
            return
        path = self.path.split("?")[0]
        if path == "/api/state":
            after = int((re.search(r"after=(\d+)", self.path) or [0, 0])[1])
            ap = load_profile()["apply"]
            return self._json({**worker.state(), "applied_today": db.applied_today(), "log": db.log_tail(after),
                               "daily_limit": ap.get("daily_limit", 100),
                               "apply_mode": worker.apply_mode or ap.get("mode", "confirm")})
        if path == "/api/vacancies":
            rows = db.list_vacancies()
            fresh = freshness.marks(rows)
            return self._json([list_row(v, fresh[v["id"]]) for v in rows])
        if path.startswith("/api/vacancy/"):
            return self._json(db.get_vacancy(path.rsplit("/", 1)[1]))
        if path == "/api/top":
            return self._json(top.picks_with_vacancies())
        if path == "/api/chats":
            return self._json(db.chats_list())
        if path == "/api/letter":
            return self._json({"text": load_letter()})
        if path == "/api/agent/vacancies":
            return self._json(top.export_vacancies())  # заодно обновляет data/agent/vacancies.json
        if path.startswith("/exports/"):
            file = exchange.EXPORT_DIR / Path(unquote(path)).name
            if not file.is_file():
                return self._json({"error": "not found"}, 404)
            return self._file(file, "application/json; charset=utf-8", download=True)
        # статика
        file = WEB / ("index.html" if path == "/" else path.lstrip("/"))
        if not file.resolve().is_relative_to(WEB.resolve()) or not file.is_file():
            return self._json({"error": "not found"}, 404)
        return self._file(file, (mimetypes.guess_type(file.name)[0] or "text/plain") + "; charset=utf-8")

    def do_POST(self):
        if self._foreign():
            return
        path = self.path.split("?")[0]
        try:
            b = self._body()
            if path == "/api/action":
                return self._action(b)

            # ---- шаг 2: «Топ вакансий» ----
            if path == "/api/top/export":
                return self._json({"files": top.build_pick_export(), "prompt": top.pick_prompt()})
            if path == "/api/top/import":
                docs = [d for d in map(exchange.extract_json, _texts(b))
                        if isinstance(d, dict) and any(d.get(g) for g in top.GROUPS)]
                if not docs:
                    return self._json({"error": "В файлах нет подборки: нужен JSON с группами top / medium / stretch"}, 400)
                merged = top.merge_picks(docs)
                received = merged.pop("_received")
                res = top.save_picks(merged)
                db.log(f"Топ вакансий: подборка из {len(docs)} ответ(ов) нейронки — {res['saved']}"
                       + (f"; нейронка увидела {received}" if received is not None else "")
                       + (f"; отброшено неизвестных id: {len(res['dropped_ids'])}" if res["dropped_ids"] else ""), "success")
                return self._json({**res, "received": received})
            if path == "/api/top":  # подборку записывает ИИ-агент (AGENT.md)
                res = top.save_picks(b)
                db.log(f"Топ вакансий: подборка от агента — {res['saved']}"
                       + (f", отброшено неизвестных id: {len(res['dropped_ids'])}" if res["dropped_ids"] else ""), "success")
                return self._json(res)

            # ---- шаг 3: ответы на анкеты ----
            if path == "/api/answers/export":
                return self._json({"files": exchange.build_export(b.get("ids") or []), "prompt": exchange.full_prompt()})
            if path == "/api/answers/import":
                total: dict = {}
                for t in _texts(b):
                    for k, val in exchange.apply_result(t).items():
                        total[k] = total.get(k, 0) + val
                return self._json(total)
            if path.startswith("/api/vacancy/"):
                return self._save_vacancy(path.rsplit("/", 1)[1], b)

            # ---- чаты: ответы работодателям ----
            if path == "/api/chats/export":
                return self._json({"files": chat_reply.build_export(b.get("ids")), "prompt": chat_reply.prompt()})
            if path == "/api/chats/import":
                return self._json(chat_reply.import_replies(_texts(b)))
            if path.startswith("/api/chat/"):  # черновик ответа: вручную из окна или ИИ-агентом
                cid = path.rsplit("/", 1)[1]
                if not db.chat_reply(cid, b.get("reply", ""), b.get("option", ""), b.get("by", "ты")):
                    return self._json({"error": "Чат не найден"}, 404)
                return self._json({"ok": True})

            if path == "/api/letter":
                text = (b.get("text") or "").strip()
                if len(text) < 20:
                    return self._json({"error": "Письмо слишком короткое"}, 400)
                save_letter(text)
                db.log("Сопроводительное письмо сохранено — оно уйдёт во все следующие отклики", "success")
                return self._json({"ok": True})
            if path == "/api/clear":
                if worker.task:
                    return self._json({"error": "Сейчас идёт работа — нажми «Стоп» и очисти список после"}, 400)
                n = db.clear_all()
                top.clear_picks()
                db.log(f"Список очищен: убрано вакансий {n}, подборка «Топ вакансий» и чаты", "success")
                return self._json({"cleared": n})
            return self._json({"error": "not found"}, 404)
        except Exception as e:  # noqa: BLE001
            return self._json({"error": str(e)}, 400)

    def _action(self, b):
        a = b.get("action")
        if a == "stop":
            worker.stop()
        elif a == "skip_confirm":
            worker.skip_flag.set()
        elif a == "set_mode":
            if b.get("mode") not in MODE_RU:
                return self._json({"error": "Неизвестный режим"}, 400)
            if worker.task == "apply" and worker.apply_mode != b["mode"]:
                db.log(f"Режим откликов: «{MODE_RU[b['mode']]}» — с текущей вакансии", "step")
            worker.apply_mode = b["mode"]
        elif a in JOBS:
            kw = {k: v for k, v in b.items() if k in ("ids", "mode", "pages", "url", "close", "quick", "any_letter") and v not in (None, [], "")}
            if a == "apply" and not kw.get("ids"):
                return self._json({"error": "Нет вакансий для отклика"}, 400)
            if a == "collect" and not kw.get("url"):
                return self._json({"error": "Вставь ссылку поиска hh.ru"}, 400)
            worker.submit(a, **kw)
        else:
            return self._json({"error": "Неизвестное действие"}, 400)
        return self._json({"ok": True})

    def _save_vacancy(self, vid, b):
        """Ручные ответы на анкету и письмо. Статус пересчитывается: без ответов на все вопросы отклик недоступен."""
        v = db.get_vacancy(vid)
        if not v:
            return self._json({"error": "Вакансия не найдена"}, 404)
        if "struck" in b:  # вычеркнуть или вернуть
            db.update_vacancy(vid, struck=int(bool(b["struck"])))
            return self._json({"ok": True})
        if "questions" in b:
            for q in b["questions"]:
                if q.get("answer_source") == "ты":
                    db.bank_put(q["question"], q.get("type", ""), q.get("options"), q.get("answer"), "ты")
            v["questions"] = b["questions"]
        if "letter" in b:
            v["letter"] = own_letter(b["letter"])  # не отличается от общего — храним пусто
        status, note = exchange.readiness(v)
        if v["status"] == "failed" and status == "ready":
            status, note = "failed", v.get("apply_note")  # неудачный отклик остаётся отмеченным, повторить можно
        db.update_vacancy(vid, questions=v.get("questions"), letter=v.get("letter"), status=status, apply_note=note)
        return self._json({"status": status, "note": note, "letter_state": exchange.letter_state(v),
                           "q_missing": len(exchange.missing_answers(v))})


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    url = f"http://localhost:{PORT}"
    print(f"HH AutoApply v2: {url}  (Ctrl+C — выход)")
    if "--no-open" not in sys.argv:
        webbrowser.open(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
