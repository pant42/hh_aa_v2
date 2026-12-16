"""SQLite-хранилище: вакансии, банк ответов, журнал."""
import json
import re
import sqlite3
import threading
import time

from .config import DATA_DIR

DB_PATH = DATA_DIR / "hh.sqlite"
_lock = threading.RLock()

# Колонки, которые хранятся как JSON
JSON_COLS = {"skills", "requirements", "rule_breakdown", "llm_pros", "llm_cons", "questions", "resume_match"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS vacancies (
    id TEXT PRIMARY KEY,
    url TEXT, title TEXT, company TEXT,
    salary_text TEXT, salary_from_net INTEGER, salary_to_net INTEGER,
    experience TEXT, work_format TEXT, area TEXT,
    skills TEXT, requirements TEXT, description TEXT,
    has_tests INTEGER, search_query TEXT,
    rule_score INTEGER, rule_breakdown TEXT, skip_reason TEXT,
    resume_best TEXT, resume_match TEXT,
    llm_score INTEGER, llm_verdict TEXT, llm_summary TEXT, llm_pros TEXT, llm_cons TEXT,
    final_score INTEGER,
    -- new | shortlist | hidden | ready | needs_answers | applied | failed | responded_before
    letter_hint TEXT,
    status TEXT DEFAULT 'new',
    questions TEXT, questions_status TEXT,
    letter TEXT, apply_note TEXT,
    collected_at REAL, applied_at REAL, updated_at REAL
);
CREATE TABLE IF NOT EXISTS answer_bank (
    key TEXT PRIMARY KEY,
    question TEXT, type TEXT, options TEXT, answer TEXT,
    source TEXT, uses INTEGER DEFAULT 0, updated_at REAL
);
CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY, url TEXT, title TEXT, company TEXT, message TEXT, color TEXT,
    unread INTEGER, kind TEXT, reason TEXT, seen_at REAL, closed_at REAL
);
CREATE TABLE IF NOT EXISTS log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, level TEXT, msg TEXT
);
"""


def connect():
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


_conn = connect()
_conn.executescript(SCHEMA)
# Новые колонки для старых баз
_cols = {r[1] for r in _conn.execute("PRAGMA table_info(vacancies)")}
if "letter_hint" not in _cols:
    _conn.execute("ALTER TABLE vacancies ADD COLUMN letter_hint TEXT")  # требование к сопроводительному письму
    _conn.commit()


def _decode(row):
    if row is None:
        return None
    d = dict(row)
    for k in JSON_COLS:
        if k in d and d[k]:
            try:
                d[k] = json.loads(d[k])
            except (TypeError, ValueError):
                pass
    return d


def _encode(data: dict) -> dict:
    out = {}
    for k, v in data.items():
        out[k] = json.dumps(v, ensure_ascii=False) if k in JSON_COLS and v is not None else v
    return out


def upsert_vacancy(data: dict):
    """Вставляет или обновляет вакансию; поля, которых нет в data, не трогает."""
    data = _encode({**data, "updated_at": time.time()})
    with _lock:
        exists = _conn.execute("SELECT 1 FROM vacancies WHERE id=?", (data["id"],)).fetchone()
        if exists:
            sets = ", ".join(f"{k}=?" for k in data if k != "id")
            _conn.execute(f"UPDATE vacancies SET {sets} WHERE id=?", [*(v for k, v in data.items() if k != "id"), data["id"]])
        else:
            cols = ", ".join(data)
            _conn.execute(f"INSERT INTO vacancies ({cols}) VALUES ({', '.join('?' * len(data))})", list(data.values()))
        _conn.commit()


def update_vacancy(vid: str, **fields):
    upsert_vacancy({"id": vid, **fields})


def get_vacancy(vid: str):
    with _lock:
        return _decode(_conn.execute("SELECT * FROM vacancies WHERE id=?", (vid,)).fetchone())


def known_ids() -> set[str]:
    with _lock:
        return {r[0] for r in _conn.execute("SELECT id FROM vacancies")}


def list_vacancies(statuses=None, order="final_score DESC, rule_score DESC"):
    q = "SELECT * FROM vacancies"
    args = []
    if statuses:
        q += f" WHERE status IN ({', '.join('?' * len(statuses))})"
        args = list(statuses)
    q += f" ORDER BY {order}"
    with _lock:
        return [_decode(r) for r in _conn.execute(q, args)]


def delete_by_status(statuses) -> int:
    """Удаляет вакансии с этими статусами (отправленные и «уже откликались» не трогаем никогда)."""
    statuses = [s for s in statuses if s not in ("applied", "responded_before")]
    with _lock:
        n = _conn.execute(f"DELETE FROM vacancies WHERE status IN ({', '.join('?' * len(statuses))})", statuses).rowcount
        _conn.commit()
    return n


def delete_ids(ids) -> tuple[int, int]:
    """Удаляет выбранные вакансии. Те, на которые отклик уже отправлен, оставляет — чтобы не откликнуться повторно.
    -> (удалено, оставлено)"""
    ids = [str(i) for i in ids]
    if not ids:
        return 0, 0
    marks = ", ".join("?" * len(ids))
    with _lock:
        kept = _conn.execute(f"SELECT COUNT(*) FROM vacancies WHERE id IN ({marks}) AND status IN ('applied','responded_before')", ids).fetchone()[0]
        n = _conn.execute(f"DELETE FROM vacancies WHERE id IN ({marks}) AND status NOT IN ('applied','responded_before')", ids).rowcount
        _conn.commit()
    return n, kept


def clear_template_letters(template: str) -> int:
    """Убирает из вакансий письма, совпадающие с общим шаблоном: при отклике всегда берётся текущий шаблон."""
    with _lock:
        n = _conn.execute("UPDATE vacancies SET letter=NULL WHERE letter IS NOT NULL AND trim(letter)=?", (template.strip(),)).rowcount
        _conn.commit()
    return n


def backfill_letter_hints(detect, template: str = "") -> int:
    """Пересчитывает требования к письму по сохранённому описанию при каждом запуске — так исправления детектора
    доходят и до уже собранных вакансий. Не трогаем вакансии, где уже есть письмо от нейронки (не шаблон):
    там требование могла найти сама нейронка. -> сколько отметок изменилось."""
    changed = 0
    with _lock:
        rows = _conn.execute("SELECT id, description, letter_hint, letter FROM vacancies").fetchall()
        for vid, desc, old, letter in rows:
            if letter and letter.strip() != template.strip():
                continue
            new = detect(desc or "")
            if new != (old or "") or old is None:
                _conn.execute("UPDATE vacancies SET letter_hint=? WHERE id=?", (new, vid))
                changed += old is not None and new != old
        _conn.commit()
    return changed


def chat_save(c: dict):
    """Чат из последнего разбора. closed_at не затираем: однажды закрытый так и помечен."""
    with _lock:
        _conn.execute(
            "INSERT INTO chats (id, url, title, company, message, color, unread, kind, reason, seen_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET url=excluded.url, title=excluded.title, "
            "company=excluded.company, message=excluded.message, color=excluded.color, unread=excluded.unread, "
            "kind=excluded.kind, reason=excluded.reason, seen_at=excluded.seen_at",
            (c["id"], c.get("url"), c.get("title"), c.get("company"), c.get("message"), c.get("color"),
             c.get("unread", 0), c.get("kind"), c.get("reason"), time.time()))
        _conn.commit()


def chat_closed(chat_id: str):
    with _lock:
        _conn.execute("UPDATE chats SET closed_at=?, unread=0 WHERE id=?", (time.time(), chat_id))
        _conn.commit()


def chats_keep_only(ids) -> int:
    """Оставить только чаты из свежего разбора hh: прочитанных и удалённых там больше нет — убрать и здесь."""
    ids = list(ids)
    with _lock:
        cur = _conn.execute(f"DELETE FROM chats WHERE id NOT IN ({','.join('?' * len(ids))})" if ids
                            else "DELETE FROM chats", ids)
        _conn.commit()
        return cur.rowcount


def chats_list():
    with _lock:
        return [dict(r) for r in _conn.execute("SELECT * FROM chats ORDER BY seen_at DESC")]


def counts() -> dict:
    with _lock:
        return {r[0]: r[1] for r in _conn.execute("SELECT status, COUNT(*) FROM vacancies GROUP BY status")}


def applied_today() -> int:
    start = time.mktime(time.localtime()[:3] + (0, 0, 0, 0, 0, -1))
    with _lock:
        return _conn.execute("SELECT COUNT(*) FROM vacancies WHERE status='applied' AND applied_at>=?", (start,)).fetchone()[0]


# ---------------- банк ответов ----------------
def question_key(question: str, qtype: str = "", options=None) -> str:
    norm = re.sub(r"[^\w]+", " ", (question or "").lower()).strip()
    opts = "|".join(sorted(o.lower().strip() for o in (options or [])))
    return f"{qtype}::{norm}::{opts}"


def bank_get(question, qtype="", options=None):
    with _lock:
        row = _conn.execute("SELECT answer FROM answer_bank WHERE key=?", (question_key(question, qtype, options),)).fetchone()
    return json.loads(row[0]) if row else None


def bank_put(question, qtype, options, answer, source="user"):
    if answer in ("", None, []):
        return
    with _lock:
        _conn.execute(
            "INSERT INTO answer_bank (key, question, type, options, answer, source, updated_at) VALUES (?,?,?,?,?,?,?) "
            "ON CONFLICT(key) DO UPDATE SET answer=excluded.answer, source=excluded.source, updated_at=excluded.updated_at",
            (question_key(question, qtype, options), question, qtype, json.dumps(options or [], ensure_ascii=False),
             json.dumps(answer, ensure_ascii=False), source, time.time()))
        _conn.commit()


def bank_list():
    with _lock:
        rows = _conn.execute("SELECT * FROM answer_bank ORDER BY updated_at DESC").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["options"] = json.loads(d["options"] or "[]")
        d["answer"] = json.loads(d["answer"])
        out.append(d)
    return out


def bank_delete(key):
    with _lock:
        _conn.execute("DELETE FROM answer_bank WHERE key=?", (key,))
        _conn.commit()


# ---------------- журнал ----------------
def log(msg: str, level: str = "info"):
    print(f"[{level}] {msg}", flush=True)
    with _lock:
        _conn.execute("INSERT INTO log (ts, level, msg) VALUES (?,?,?)", (time.time(), level, msg))
        _conn.commit()


def log_tail(after_id: int = 0, limit: int = 200):
    with _lock:
        rows = _conn.execute("SELECT * FROM log WHERE id>? ORDER BY id DESC LIMIT ?", (after_id, limit)).fetchall()
    return [dict(r) for r in reversed(rows)]
