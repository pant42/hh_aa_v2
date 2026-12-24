"""SQLite-хранилище: вакансии, банк ответов, чаты, журнал."""
import json
import re
import sqlite3
import threading
import time

from .config import DATA_DIR

DB_PATH = DATA_DIR / "hh.sqlite"
_lock = threading.RLock()
DESC_MAX = 4000  # столько символов описания храним

# Колонки, которые хранятся как JSON
JSON_COLS = {"skills", "requirements", "questions"}

# Статусы вакансии:
#   needs_answers — есть вопросы анкеты без ответа или письмо не выполняет требование работодателя
#   ready         — можно откликаться
#   failed        — отклик не удался (можно повторить)
#   applied       — отклик отправлен
#   responded_before — отклик был раньше (видно на hh); в списках не показывается
#   archived      — после «Очистить список»: в списках не показывается, нужен, чтобы не откликнуться повторно
HIDDEN_STATUSES = ("responded_before", "archived")
SENT_STATUSES = ("applied", "responded_before", "archived")

SCHEMA = """
CREATE TABLE IF NOT EXISTS vacancies (
    id TEXT PRIMARY KEY,
    url TEXT, title TEXT, company TEXT,
    salary_text TEXT, salary_from_net INTEGER, salary_to_net INTEGER,
    experience TEXT, work_format TEXT, area TEXT,
    skills TEXT, requirements TEXT, description TEXT,
    has_tests INTEGER, search_query TEXT,
    letter_hint TEXT,
    status TEXT,
    questions TEXT, questions_status TEXT,
    letter TEXT, apply_note TEXT, llm_summary TEXT,
    struck INTEGER,  -- вычеркнута кандидатом: видна в списках, но не выгружается и не откликается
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
-- История всех встреченных вакансий: переживает «Очистить список», по ней видно пересозданные (core/freshness.py)
CREATE TABLE IF NOT EXISTS seen (
    id TEXT PRIMARY KEY, company TEXT, company_key TEXT, title TEXT, area TEXT, description TEXT,
    created_at REAL, published_at REAL, responses INTEGER, first_seen REAL, last_seen REAL
);
CREATE INDEX IF NOT EXISTS seen_company ON seen (company_key);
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
for _c, _t in (("letter_hint", "TEXT"), ("llm_summary", "TEXT"), ("struck", "INTEGER")):
    if _c not in _cols:
        _conn.execute(f"ALTER TABLE vacancies ADD COLUMN {_c} {_t}")
# Переписка открытого чата и черновик ответа (вкладка «Чаты» → «Ответ»)
_ccols = {r[1] for r in _conn.execute("PRAGMA table_info(chats)")}
for _c, _t in (("thread", "TEXT"), ("options", "TEXT"), ("reply", "TEXT"), ("reply_option", "TEXT"),
               ("reply_by", "TEXT"), ("read_at", "REAL"), ("sent_at", "REAL"), ("sent_text", "TEXT")):
    if _c not in _ccols:
        _conn.execute(f"ALTER TABLE chats ADD COLUMN {_c} {_t}")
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
    return {k: json.dumps(v, ensure_ascii=False) if k in JSON_COLS and v is not None else v for k, v in data.items()}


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


def list_vacancies() -> list[dict]:
    """Вакансии для вкладок: всё, кроме скрытых служебных статусов. Свежесобранные сверху."""
    with _lock:
        rows = _conn.execute(f"SELECT * FROM vacancies WHERE status NOT IN ({', '.join('?' * len(HIDDEN_STATUSES))}) "
                             "ORDER BY collected_at DESC", HIDDEN_STATUSES)
        return [_decode(r) for r in rows]


# ---------------- история вакансий ----------------
SEEN_FIELDS = ("company", "company_key", "title", "area", "description", "created_at", "published_at", "responses")


LEGAL_FORMS = {"ооо", "оао", "зао", "пао", "ао", "ип"}


def company_key(name) -> str:
    """«ООО АФЛТ-Системс» со страницы и «АФЛТ-Системс» из выдачи — одна компания."""
    words = re.findall(r"\w+", (name or "").lower())
    return " ".join([w for w in words if w not in LEGAL_FORMS] or words)


def see_vacancies(items: list[dict]):
    """Запоминает вакансии в истории. Пустые поля не затирают то, что уже известно."""
    now = time.time()
    with _lock:
        for it in items:
            d = {**it, "company_key": company_key(it.get("company"))}
            vals = [d.get(k) or None for k in SEEN_FIELDS]
            _conn.execute(
                f"INSERT INTO seen (id, {', '.join(SEEN_FIELDS)}, first_seen, last_seen) "
                f"VALUES (?, {', '.join('?' * len(SEEN_FIELDS))}, ?, ?) ON CONFLICT(id) DO UPDATE SET "
                + ", ".join(f"{k}=COALESCE(excluded.{k}, seen.{k})" for k in SEEN_FIELDS) + ", last_seen=excluded.last_seen",
                [str(it["id"]), *vals, it.get("collected_at") or now, it.get("collected_at") or now])
        _conn.commit()


def seen_by(column: str, values) -> list[dict]:
    """Записи истории, у которых column (id или company_key) входит в values."""
    values, out = [v for v in set(values) if v], []
    with _lock:
        for i in range(0, len(values), 500):  # у SQLite есть предел на число параметров
            part = values[i:i + 500]
            out += [dict(r) for r in _conn.execute(f"SELECT * FROM seen WHERE {column} IN ({','.join('?' * len(part))})", part)]
    return out


def seed_seen() -> int:
    """Вакансии, собранные до появления истории, — в историю (один раз, повторно ничего не меняет)."""
    with _lock:
        rows = [dict(r) for r in _conn.execute("SELECT id, company, title, area, description, collected_at FROM vacancies "
                                               "WHERE id NOT IN (SELECT id FROM seen)")]
    see_vacancies(rows)
    return len(rows)


def clear_all() -> int:
    """«Очистить список»: вакансии и чаты удаляются. Отправленные отклики остаются невидимой отметкой
    (archived) — иначе следующий сбор предложил бы откликнуться на них снова. -> сколько вакансий убрано из списков."""
    with _lock:
        n = _conn.execute(f"SELECT COUNT(*) FROM vacancies WHERE status NOT IN ({', '.join('?' * len(HIDDEN_STATUSES))})",
                          HIDDEN_STATUSES).fetchone()[0]
        _conn.execute("UPDATE vacancies SET status='archived' WHERE status IN ('applied', 'responded_before')")
        _conn.execute("DELETE FROM vacancies WHERE status != 'archived'")
        _conn.execute("DELETE FROM chats")
        _conn.commit()
    return n


def clear_template_letters(template: str) -> int:
    """Убирает из вакансий письма, совпадающие с общим шаблоном: при отклике всегда берётся текущий шаблон."""
    with _lock:
        n = _conn.execute("UPDATE vacancies SET letter=NULL WHERE letter IS NOT NULL AND trim(letter)=?", (template.strip(),)).rowcount
        _conn.commit()
    return n


def backfill_letter_hints(detect, template: str = "") -> int:
    """Пересчитывает требования к письму по сохранённому описанию при каждом запуске — так исправления детектора
    доходят и до уже собранных вакансий. Не трогаем вакансии, где уже есть письмо от нейронки (не шаблон):
    там требование могла найти сама нейронка. У длинных описаний найденное при сборе не трогаем: в базе только их начало,
    а кодовое слово часто в самом конце. -> сколько отметок изменилось."""
    changed = 0
    with _lock:
        rows = _conn.execute("SELECT id, description, letter_hint, letter FROM vacancies").fetchall()
        for vid, desc, old, letter in rows:
            if letter and letter.strip() != template.strip():
                continue
            new = detect(desc or "")
            if old and len(desc or "") >= DESC_MAX:
                continue
            if new != (old or "") or old is None:
                _conn.execute("UPDATE vacancies SET letter_hint=? WHERE id=?", (new, vid))
                changed += old is not None and new != old
        _conn.commit()
    return changed


def applied_today() -> int:
    start = time.mktime(time.localtime()[:3] + (0, 0, 0, 0, 0, -1))
    with _lock:
        return _conn.execute("SELECT COUNT(*) FROM vacancies WHERE status IN ('applied', 'archived') AND applied_at>=?",
                             (start,)).fetchone()[0]


# ---------------- чаты ----------------
def chat_save(c: dict):
    """Чат из последнего разбора. closed_at не затираем: однажды закрытый так и помечен."""
    with _lock:
        _conn.execute(
            "INSERT INTO chats (id, url, title, company, message, color, unread, kind, reason, seen_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET "
            # работодатель написал после твоего ответа — чат снова ждёт ответа
            "sent_at=CASE WHEN excluded.unread>0 AND excluded.message IS NOT chats.message THEN NULL ELSE chats.sent_at END, "
            "url=excluded.url, title=excluded.title, "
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
    """Оставить только чаты из свежего разбора hh: прочитанных и удалённых там больше нет — убрать и здесь.
    Чаты, переписку которых мы открыли (read_at), остаются: на hh они стали прочитанными, но ответ ещё готовится."""
    ids = list(ids)
    with _lock:
        cur = _conn.execute(f"DELETE FROM chats WHERE read_at IS NULL AND id NOT IN ({','.join('?' * len(ids))})" if ids
                            else "DELETE FROM chats WHERE read_at IS NULL", ids)
        _conn.commit()
        return cur.rowcount


def chats_list():
    with _lock:
        rows = [dict(r) for r in _conn.execute("SELECT * FROM chats ORDER BY seen_at DESC")]
    for r in rows:
        for k in ("thread", "options"):
            r[k] = json.loads(r[k]) if r.get(k) else []
    return rows


def chat_thread(chat_id: str, messages: list, options: list):
    """Переписка, прочитанная со страницы чата, и варианты ответа (кнопки в ленте)."""
    with _lock:
        _conn.execute("UPDATE chats SET thread=?, options=?, read_at=? WHERE id=?",
                      (json.dumps(messages, ensure_ascii=False), json.dumps(options, ensure_ascii=False), time.time(), str(chat_id)))
        _conn.commit()


def chat_reply(chat_id: str, reply: str, option: str = "", by: str = "") -> bool:
    """Черновик ответа: текст и выбранный вариант (если в чате были кнопки-варианты)."""
    with _lock:
        cur = _conn.execute("UPDATE chats SET reply=?, reply_option=?, reply_by=? WHERE id=?",
                            ((reply or "").strip(), (option or "").strip(), by, str(chat_id)))
        _conn.commit()
        return cur.rowcount > 0


def chat_sent(chat_id: str, text: str):
    """Ответ ушёл в чат hh: запоминаем что и когда, черновик очищаем."""
    with _lock:
        _conn.execute("UPDATE chats SET sent_at=?, sent_text=?, reply='', reply_option='' WHERE id=?",
                      (time.time(), text, str(chat_id)))
        _conn.commit()


# ---------------- банк ответов ----------------
def question_key(question: str, qtype: str = "", options=None) -> str:
    norm = re.sub(r"[^\w]+", " ", (question or "").lower()).strip()
    opts = "|".join(sorted(o.lower().strip() for o in (options or [])))
    return f"{qtype}::{norm}::{opts}"


def bank_get(question, qtype="", options=None):
    with _lock:
        row = _conn.execute("SELECT answer FROM answer_bank WHERE key=?", (question_key(question, qtype, options),)).fetchone()
    return json.loads(row[0]) if row else None


def bank_put(question, qtype, options, answer, source="ты"):
    if answer in ("", None, []):
        return
    with _lock:
        _conn.execute(
            "INSERT INTO answer_bank (key, question, type, options, answer, source, updated_at) VALUES (?,?,?,?,?,?,?) "
            "ON CONFLICT(key) DO UPDATE SET answer=excluded.answer, source=excluded.source, updated_at=excluded.updated_at",
            (question_key(question, qtype, options), question, qtype, json.dumps(options or [], ensure_ascii=False),
             json.dumps(answer, ensure_ascii=False), source, time.time()))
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
