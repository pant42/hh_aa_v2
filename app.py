"""HH AutoApply v2 — локальный дашборд: http://localhost:8770"""
import json
import mimetypes
import os
import re
import sys
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
for _s in (sys.stdout, sys.stderr):  # консоль Windows (cp1251) не должна падать на ₽ и ✓
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
from core import agent, db, exchange, letter_req, llm, scoring  # noqa: E402
from core.config import load_letter, load_profile, load_resumes, own_letter, ROOT, save_letter  # noqa: E402
from core.pipeline import Worker  # noqa: E402

PORT = int(os.environ.get("PORT") or 8770)
WEB = ROOT / "web"
worker = Worker()
db.clear_template_letters(load_letter())  # старые копии общего шаблона в вакансиях — убрать, иначе правки письма до них не дойдут
_n = db.backfill_letter_hints(letter_req.detect, load_letter())
if _n:
    db.log(f"Пересчитаны отметки ✉ требования к письму: изменено {_n}", "info")

# Поля для таблицы (без длинных текстов)
LIST_FIELDS = ["id", "url", "title", "company", "salary_text", "salary_from_net", "salary_to_net", "experience",
               "work_format", "area", "skills", "rule_score", "rule_breakdown", "skip_reason", "resume_best",
               "resume_match", "llm_score", "llm_verdict", "llm_summary", "llm_pros", "llm_cons", "final_score",
               "status", "questions_status", "has_tests", "apply_note", "applied_at", "collected_at", "letter_hint", "letter"]


def import_legacy(text: str) -> int:
    """Импорт старых выгрузок hh-vacinfo (JSON или data.js из vacancy-analytics)."""
    text = re.sub(r"^\s*window\.\w+\s*=\s*", "", text.strip()).rstrip(";")
    items = json.loads(text)
    if isinstance(items, dict):
        items = items.get("vacancies") or items.get("items") or [items]
    profile, resumes = load_profile(), load_resumes()
    n = 0
    for it in items:
        vid = str(it.get("vacancyId") or it.get("id") or "")
        if not vid or db.get_vacancy(vid):
            continue
        q = it.get("questions") or {}
        url = it.get("pageUrl") or it.get("vacancyUrl") or ""
        if "/vacancy/" not in url:
            url = (url.split("/applicant/")[0] if "/applicant/" in url else "https://hh.ru") + f"/vacancy/{vid}"
        v = {"id": vid, "url": url,
             "title": it.get("title") or it.get("vacancyTitle"), "company": it.get("company") or it.get("companyName"),
             "salary_text": it.get("salary"), "experience": it.get("experience"),
             "skills": it.get("skills") or [], "requirements": it.get("requirements") or [],
             "description": it.get("description") or "",
             "has_tests": it.get("hasTests") if it.get("hasTests") is not None else it.get("hasQuestions"),
             "questions": (q.get("answers") if isinstance(q, dict) else None) or it.get("answers") or None,
             "questions_status": it.get("questionsStatus"), "status": "new", "collected_at": time.time(),
             "search_query": "импорт", "letter_hint": letter_req.detect(it.get("description") or "")}
        v["salary_from_net"], v["salary_to_net"] = scoring.parse_salary(v["salary_text"])
        v.update(scoring.rule_score(v, profile, resumes))
        v["final_score"] = scoring.final_score(v, profile)
        db.upsert_vacancy(v)
        n += 1
    return n


def manual_prompt(kind: str, ids: list[str]) -> str:
    """Промпт для ручного режима: вставить в любой чат (Gemini, DeepSeek, ChatGPT...) и вставить ответ обратно."""
    profile, resumes = load_profile(), load_resumes()
    rows = [db.get_vacancy(i) for i in ids]
    rows = [r for r in rows if r]
    if kind == "score":
        return llm.SCORE_SYSTEM + "\n\n" + llm.score_prompt(profile, resumes, rows)
    if kind == "answers":
        parts = []
        for v in rows:
            qs = [q for q in (v.get("questions") or []) if q.get("answer") in ("", None, [])]
            if qs:
                parts.append({"vacancyId": v["id"], "title": v["title"], "company": v["company"],
                              "questions": [{"index": i, "question": q["question"], "type": q.get("type"),
                                             "options": q.get("options"), "customOptions": q.get("customOptions")}
                                            for i, q in enumerate(v["questions"]) if q in qs]})
        resume = next(iter(resumes.values()), "")
        return (llm.ANSWER_SYSTEM + f"\n\nПравила кандидата:\n{profile['answers']['rules']}\n\nРезюме:\n{resume}\n\n"
                "Анкеты:\n" + json.dumps(parts, ensure_ascii=False) +
                "\n\nФормат answer: radio — строка из options дословно; checkbox — массив из options; "
                "нет подходящего и есть customOptions — {\"option\": \"<вариант>\", \"text\": \"<текст>\"}; textarea/input — строка.\n"
                'Верни JSON: {"vacancies":[{"vacancyId":"...","answers":[{"index":0,"answer":...}]}]}')
    raise ValueError(kind)


def manual_result(kind: str, text: str) -> int:
    if kind == "score":
        return worker.apply_scores(text)
    data = llm.extract_json(text)
    n = 0
    for item in data.get("vacancies", []):
        v = db.get_vacancy(str(item.get("vacancyId")))
        if not v or not v.get("questions"):
            continue
        for a in item.get("answers", []):
            i = int(a.get("index", -1))
            if 0 <= i < len(v["questions"]) and a.get("answer") not in ("", None, []):
                v["questions"][i]["answer"] = a["answer"]
                v["questions"][i]["answer_source"] = "нейронка"
                n += 1
        missing = [q for q in v["questions"] if q.get("answer") in ("", None, []) and q.get("type") != "unknown"]
        db.update_vacancy(v["id"], questions=v["questions"], status="needs_answers" if missing else "ready",
                          letter=v.get("letter"))
    return n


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

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/api/state":
            after = int((re.search(r"after=(\d+)", self.path) or [0, 0])[1])
            name, _ = llm.provider_info(load_profile())
            return self._json({**worker.state(), "counts": db.counts(), "applied_today": db.applied_today(),
                               "log": db.log_tail(after), "llm_provider": name,
                               "resumes": list(load_resumes()), "apply_mode": load_profile()["apply"].get("mode")})
        if path == "/api/vacancies":
            rows = db.list_vacancies()
            return self._json([{k: r.get(k) for k in LIST_FIELDS} | {"q_count": len(r.get("questions") or [])} for r in rows])
        if path.startswith("/api/vacancy/"):
            return self._json(db.get_vacancy(path.rsplit("/", 1)[1]))
        if path == "/api/bank":
            return self._json(db.bank_list())
        if path == "/api/letter":
            return self._json({"text": load_letter()})
        if path == "/api/agent/vacancies":
            return self._json(agent.export_vacancies())  # заодно обновляет data/agent/vacancies.json
        if path == "/api/agent/picks":
            return self._json(agent.picks_with_vacancies())
        if path == "/api/chats":
            return self._json(db.chats_list())
        if path == "/api/prompt":
            return self._json({"prompt": exchange.full_prompt()})
        if path == "/api/agent/prompt":
            return self._json({"prompt": agent.pick_prompt(), "resumes": len(agent.real_resumes())})
        if path.startswith("/exports/"):
            from urllib.parse import unquote
            file = exchange.EXPORT_DIR / Path(unquote(path)).name
            if not file.is_file():
                return self._json({"error": "not found"}, 404)
            body = file.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Disposition", f'attachment; filename="{file.name}"')
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        # статика
        file = WEB / ("index.html" if path == "/" else path.lstrip("/"))
        if not file.resolve().is_relative_to(WEB.resolve()) or not file.is_file():
            return self._json({"error": "not found"}, 404)
        body = file.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", (mimetypes.guess_type(file.name)[0] or "text/plain") + "; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        path = self.path.split("?")[0]
        try:
            b = self._body()
            if path == "/api/action":
                a = b["action"]
                if a == "stop":
                    worker.stop()
                elif a == "skip_confirm":
                    worker.skip_flag.set()
                elif a == "set_mode":
                    from core.pipeline import MODE_RU
                    if b.get("mode") in MODE_RU:
                        if worker.task == "apply" and worker.apply_mode != b["mode"]:
                            db.log(f"Режим откликов: «{MODE_RU[b['mode']]}» — с текущей вакансии", "step")
                        worker.apply_mode = b["mode"]
                elif a in ("open_browser", "collect", "rescore", "llm_score", "prepare", "apply", "import_resumes", "chats", "check_responded", "letter_after"):
                    kw = {k: v for k, v in b.items() if k in ("ids", "mode", "force", "pages", "url", "close") and v not in (None, [], "")}
                    if a in ("prepare", "apply") and not kw.get("ids"):
                        return self._json({"error": "Не выбраны вакансии"}, 400)
                    worker.submit(a, **kw)
                    db.log(f"В очереди: {a}" + (f" ({len(kw['ids'])} шт.)" if kw.get("ids") else ""))
                else:
                    return self._json({"error": "unknown action"}, 400)
                return self._json({"ok": True})
            if path == "/api/agent/picks/strike":
                struck = bool(b.get("struck", True))
                ok = agent.strike_pick(str(b.get("id", "")), struck)
                v = db.get_vacancy(str(b.get("id", ""))) or {}
                if ok:
                    db.log(f"AI Help: {'вычеркнута' if struck else 'возвращена'} — {v.get('title', b.get('id'))}")
                return self._json({"ok": ok, "struck": struck})
            if path == "/api/agent/export":
                return self._json({"files": agent.build_pick_export()})
            if path == "/api/agent/picks/import":
                # Ответы нейронки по частям (один или несколько файлов) → одна подборка 5 / 10 / 20
                docs = []
                for t in b.get("texts") or []:
                    d = llm.extract_json(t)
                    if isinstance(d, dict) and any(d.get(g) for g in agent.GROUPS):
                        docs.append(d)
                if not docs:
                    return self._json({"error": "В файлах нет подборки: нужен JSON с группами top / medium / stretch"}, 400)
                merged = agent.merge_picks(docs)
                overflow = merged.pop("_overflow")
                received, evaluated = merged.pop("_received"), merged.pop("_evaluated")
                res = agent.save_picks(merged)
                db.log(f"AI Help: подборка из {len(docs)} ответ(ов) нейронки — {res['saved']}"
                       + (f"; нейронка увидела {received}, оценила {evaluated}" if received is not None else "")
                       + (f", не вошло по score: {overflow}" if overflow else "")
                       + (f", отброшено неизвестных id: {len(res['dropped_ids'])}" if res["dropped_ids"] else ""), "success")
                return self._json({**res, "parts": len(docs), "overflow": overflow,
                                   "received": received, "evaluated": evaluated})
            if path == "/api/agent/picks":
                res = agent.save_picks(b)
                db.log(f"AI Help: сохранена подборка {res['saved']}"
                       + (f", отброшено неизвестных id: {len(res['dropped_ids'])}" if res["dropped_ids"] else ""), "success")
                return self._json(res)
            if path == "/api/letter":
                text = (b.get("text") or "").strip()
                if len(text) < 20:
                    return self._json({"error": "Письмо слишком короткое"}, 400)
                save_letter(text)
                db.log("Сопроводительное письмо сохранено — оно уйдёт во все следующие отклики", "success")
                return self._json({"ok": True})
            if path == "/api/delete":
                n, kept = db.delete_ids(b.get("ids") or [])
                db.log(f"Удалено из списка: {n}" + (f" (оставлено {kept} с отправленным откликом)" if kept else ""), "success")
                return self._json({"deleted": n, "kept": kept})
            if path == "/api/clear":
                n = db.delete_by_status(["new", "hidden"])
                db.log(f"Подбор очищен: удалено {n} вакансий (отклики и отправленные не тронуты)", "success")
                return self._json({"deleted": n})
            if path == "/api/status":
                for vid in b["ids"]:
                    db.update_vacancy(vid, status=b["status"])
                return self._json({"ok": True})
            if path.startswith("/api/vacancy/"):
                vid = path.rsplit("/", 1)[1]
                fields = {k: b[k] for k in ("questions", "letter", "status") if k in b}
                if "questions" in fields:
                    for q in fields["questions"]:
                        if q.get("answer") not in ("", None, []) and q.get("answer_source") == "ты":
                            db.bank_put(q["question"], q.get("type", ""), q.get("options"), q["answer"], "ты")
                    missing = [q for q in fields["questions"] if q.get("answer") in ("", None, []) and q.get("type") != "unknown"]
                    fields.setdefault("status", "needs_answers" if missing else "ready")
                    fields["apply_note"] = f"без ответа: {len(missing)}" if missing else None
                # ✉ работодатель требует кодовое слово / первую строку — письмо должно это содержать
                cur = db.get_vacancy(vid) or {}
                if cur.get("letter_hint") and "letter" in fields and fields.get("status", cur.get("status")) == "ready":
                    lost = exchange.letter_problems(cur["letter_hint"], fields["letter"] or "")
                    if lost or (fields["letter"] or "").strip() == load_letter().strip():
                        fields["status"] = "needs_answers"
                        fields["apply_note"] = "✉ письмо не выполняет требование работодателя" + (
                            f": нет {', '.join('«' + t + '»' for t in lost)}" if lost else "")
                if "letter" in fields:
                    fields["letter"] = own_letter(fields["letter"])  # не отличается от общего — храним пусто
                db.update_vacancy(vid, **fields)
                return self._json({"ok": True})
            if path == "/api/bank":
                if b.get("delete"):
                    db.bank_delete(b["delete"])
                else:
                    db.bank_put(b["question"], b.get("type", ""), b.get("options"), b["answer"], "ты")
                return self._json({"ok": True})
            if path == "/api/import":
                text = b["text"]
                # Ответ нейронки (decision apply/skip) — или исходная выгрузка (pipeline / hh-vacinfo / data.js)
                if '"decision"' in text or '"verdict"' in text or '"results"' in text:
                    res = exchange.apply_result(text)
                    if res["vacancies"] or not res["unprocessed"]:
                        return self._json({"result": res})
                n = import_legacy(text)
                db.log(f"Импортировано вакансий: {n}", "success")
                return self._json({"imported": n})
            if path == "/api/export":
                return self._json({"files": exchange.build_export(b.get("ids") or [])})
            if path == "/api/manual/prompt":
                return self._json({"prompt": manual_prompt(b["kind"], b["ids"])})
            if path == "/api/manual/result":
                n = manual_result(b["kind"], b["text"])
                db.log(f"Ответ нейронки загружен: {n}", "success")
                return self._json({"applied": n})
            return self._json({"error": "not found"}, 404)
        except Exception as e:  # noqa: BLE001
            return self._json({"error": str(e)}, 400)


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
