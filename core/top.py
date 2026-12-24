"""«Топ вакансий»: нейронка сортирует собранные вакансии по резюме в три группы.

Два пути, результат один — data/agent/picks.json:
  чат (DeepSeek, ChatGPT…) — exports/podborka_*.json + промпт → ответ загружается в дашборд (можно частями);
  ИИ-агент с доступом к папке — читает data/agent/vacancies.json и пишет picks.json сам (AGENT.md).
Группы: top, medium, stretch — сколько подошло, столько и есть; у каждой вакансии — почему подходит и риски.
"""
import json
import time

from . import db
from .config import CONFIG_DIR, DATA_DIR, load_profile, load_resumes, local_or_example

AGENT_DIR = DATA_DIR / "agent"
VACANCIES_FILE = AGENT_DIR / "vacancies.json"
PICKS_FILE = AGENT_DIR / "picks.json"
GROUPS = ("top", "medium", "stretch")


def vacancy_card(v: dict, desc_max: int = 1500) -> dict:
    """Компактная карточка вакансии для агента: всё нужное для оценки, без служебных полей."""
    return {
        "id": v["id"],
        "url": v.get("url"),
        "title": v.get("title"),
        "company": v.get("company"),
        "salary": v.get("salary_text") or "не указана",
        "salary_net_from": v.get("salary_from_net"),
        "salary_net_to": v.get("salary_to_net"),
        "experience": v.get("experience"),
        "format": v.get("work_format"),
        "city": v.get("area"),
        "skills": v.get("skills") or [],
        "requirements": (v.get("requirements") or [])[:25],
        "description": (v.get("description") or "")[:desc_max],
        "has_questions": bool(v.get("questions") or v.get("has_tests")),
        "letter_requirement": v.get("letter_hint") or None,
        "status": v.get("status"),
    }


def _open_vacancies() -> list[dict]:
    """Вакансии, на которые ещё не откликались и которые кандидат не вычеркнул."""
    return [v for v in db.list_vacancies() if v["status"] not in db.SENT_STATUSES and not v.get("struck")]


def export_vacancies() -> dict:
    """Пишет data/agent/vacancies.json и возвращает его содержимое."""
    rows = _open_vacancies()
    me = load_profile().get("me", {})
    doc = {
        "generated_at": time.strftime("%Y-%m-%d %H:%M"),
        "about": "Вакансии из списка HH AutoApply. Оцени их по резюме из config/resumes/*.md и запиши подборку "
                 "в data/agent/picks.json (формат — в AGENT.md).",
        "candidate_wishes": {"salary_min_net": me.get("salary_min_net"), "city": me.get("city"),
                             "formats": "удалённо или гибрид", "experience_years": me.get("experience_years")},
        "resume_files": [f"config/resumes/{n}.md" for n in load_resumes()],
        "count": len(rows),
        "vacancies": [vacancy_card(v) for v in rows],
    }
    AGENT_DIR.mkdir(parents=True, exist_ok=True)
    VACANCIES_FILE.write_text(json.dumps(doc, ensure_ascii=False, indent=1), encoding="utf-8")
    return doc


def load_picks() -> dict:
    if not PICKS_FILE.exists():
        return {}
    try:
        return json.loads(PICKS_FILE.read_text(encoding="utf-8"))
    except ValueError as e:
        return {"error": f"picks.json не читается: {e}"}


def save_picks(data: dict) -> dict:
    """Проверяет подборку агента и сохраняет. Выдуманные id отбрасывает."""
    known = db.known_ids()
    clean, dropped = {}, []
    for g in GROUPS:
        items = []
        for it in data.get(g) or []:
            vid = str(it.get("id", "")).strip()
            if vid in known:
                item = {"id": vid, "why": str(it.get("why", "")).strip(), "risks": str(it.get("risks", "")).strip()}
                if isinstance(it.get("score"), (int, float)):
                    item["score"] = it["score"]
                items.append(item)
            else:
                dropped.append(vid)
        clean[g] = items
    clean["summary"] = str(data.get("summary", "")).strip()
    clean["by"] = str(data.get("by", "агент")).strip()
    clean["generated_at"] = data.get("generated_at") or time.strftime("%Y-%m-%d %H:%M")
    AGENT_DIR.mkdir(parents=True, exist_ok=True)
    PICKS_FILE.write_text(json.dumps(clean, ensure_ascii=False, indent=1), encoding="utf-8")
    return {"saved": {g: len(clean[g]) for g in GROUPS}, "dropped_ids": dropped}


def clear_picks():
    if PICKS_FILE.exists():
        PICKS_FILE.unlink()


def move_strikes_to_db():
    """Раньше вычёркивание хранилось в picks.json, теперь это свойство самой вакансии: переносим один раз."""
    p = load_picks()
    struck = [it for g in GROUPS for it in p.get(g) or [] if it.pop("struck", None)]
    for it in struck:
        if db.get_vacancy(it["id"]):
            db.update_vacancy(it["id"], struck=1)
    if struck:
        PICKS_FILE.write_text(json.dumps(p, ensure_ascii=False, indent=1), encoding="utf-8")


def picks_with_vacancies() -> dict:
    """Подборка + свежие данные вакансий из базы — для вкладки «Топ вакансий»."""
    p = load_picks()
    if not p or p.get("error"):
        return p
    out = {k: p.get(k) for k in ("summary", "by", "generated_at")}
    for g in GROUPS:
        items = []
        for it in p.get(g) or []:
            v = db.get_vacancy(it["id"])
            if v:
                items.append({**it, "struck": bool(v.get("struck")), "vacancy": vacancy_card(v, desc_max=0)})
        out[g] = items
    return out


# ============================================================
#  Подборка через любой чат (DeepSeek, ChatGPT…): свой промпт, свои файлы, загрузка частями
# ============================================================
PICK_PROMPT_FILE = CONFIG_DIR / "промпт-подборка.txt"
# Сколько вакансий в одном файле podborka_*.json: [export] pick_chunk в profile.toml, 0 — всё одним файлом.
# По умолчанию один файл: несколько вложений DeepSeek не видит. Если он обрежет большой файл — поставь 30.
PICK_CHUNK_DEFAULT = 0
PICK_DESC_MAX = 700      # описание короче, чем для откликов: для подборки хватает
PICK_REQ_MAX = 10        # пунктов требований (они во многом повторяют описание)


def candidate_block() -> str:
    """Пожелания и резюме текстом — вставляются прямо в промпт: вложенный файл резюме чаты нередко не читают."""
    parts = []
    if (CONFIG_DIR / "profile.toml").exists():
        me = load_profile().get("me", {})
        wishes = [f"зарплата от {me['salary_min_net']} ₽ на руки" if me.get("salary_min_net") else "",
                  f"город: {me['city']}" if me.get("city") else "",
                  f"опыт: {me['experience_years']} г." if me.get("experience_years") else "",
                  "формат: удалённо или гибрид"]
        parts.append("МОИ ПОЖЕЛАНИЯ: " + "; ".join(w for w in wishes if w))
    resumes = real_resumes()
    if resumes:
        for name, text in resumes.items():
            parts.append(f"=== МОЁ РЕЗЮМЕ ({name}) ===\n{text.strip()}")
    else:
        # Резюме не хранится в приложении — кандидат прикладывает его сам в чате (файлом или текстом)
        parts.append("=== МОЁ РЕЗЮМЕ ===\nПриложено к этому сообщению отдельно (файлом или текстом ниже). "
                     "Прочитай его ПЕРВЫМ. Если резюме не видно — напиши это первой строкой и остановись.")
    return "\n\n".join(parts)


def real_resumes() -> dict[str, str]:
    """Резюме кандидата без шаблона-примера из репозитория."""
    return {k: v for k, v in load_resumes().items() if k != "example"}


def pick_prompt() -> str:
    text = local_or_example(PICK_PROMPT_FILE.name).read_text(encoding="utf-8").rstrip()
    return text + "\n\n" + candidate_block() + "\n"


def build_pick_export() -> list[dict]:
    """exports/podborka_<дата>[_partNofM].json — вакансии для «Топ вакансий».
    Возвращает [{"name": файл, "count": вакансий в нём}]."""
    from .exchange import EXPORT_DIR
    rows = _open_vacancies()
    if not rows:
        raise ValueError("Нечего выгружать: в списке нет вакансий")
    cards = []
    for v in rows:
        c = vacancy_card(v, desc_max=PICK_DESC_MAX)
        c.pop("status", None)
        c.pop("url", None)
        c["requirements"] = [r[:160] for r in c["requirements"][:PICK_REQ_MAX]]
        cards.append({k: val for k, val in c.items() if val not in (None, [], "")})
    EXPORT_DIR.mkdir(exist_ok=True)
    stamp = time.strftime("%Y-%m-%d_%H%M")
    size = int(load_profile().get("export", {}).get("pick_chunk", PICK_CHUNK_DEFAULT) or 0) or len(cards)
    parts = [cards[i:i + size] for i in range(0, len(cards), size)]
    names = []
    for n, part in enumerate(parts, 1):
        name = f"podborka_{stamp}" + (f"_part{n}of{len(parts)}" if len(parts) > 1 else "") + ".json"
        (EXPORT_DIR / name).write_text("[\n" + ",\n".join(json.dumps(c, ensure_ascii=False) for c in part) + "\n]",
                                       encoding="utf-8")
        names.append({"name": name, "count": len(part)})
    db.log(f"Топ вакансий: выгружено {len(cards)} вакансий для подборки → {len(names)} файл(ов): "
           + ", ".join(f"{f['name']} ({f['count']})" for f in names)
           + ". Проверь, что нейронка оценила столько же — при больших файлах бывают потери", "success")
    return names


def merge_picks(docs: list[dict]) -> dict:
    """Сводит ответы по частям в одну подборку, внутри группы — по score. Вакансия из нескольких частей
    попадает в лучшую из своих групп."""
    rank = {g: i for i, g in enumerate(GROUPS)}
    best: dict[str, tuple] = {}
    order = 0
    for doc in docs:
        for g in GROUPS:
            for it in doc.get(g) or []:
                vid = str(it.get("id", "")).strip()
                if not vid:
                    continue
                try:
                    score = float(it.get("score"))
                except (TypeError, ValueError):
                    score = None
                key = (rank[g], -(score if score is not None else 0), order)
                order += 1
                if vid not in best or key < best[vid][0]:
                    best[vid] = (key, it)
    ordered = sorted(best.values(), key=lambda x: x[0])
    out = {g: [it for key, it in ordered if key[0] == rank[g]] for g in GROUPS}
    summaries = [str(d.get("summary", "")).strip() for d in docs if str(d.get("summary", "")).strip()]
    out["summary"] = "\n".join(dict.fromkeys(summaries))
    out["by"] = next((str(d["by"]) for d in docs if d.get("by")), "нейронка")
    out["generated_at"] = time.strftime("%Y-%m-%d %H:%M")
    # Сколько вакансий нейронка увидела, по всем частям; None — модель не указала
    received = [d["received"] for d in docs if isinstance(d.get("received"), (int, float))]
    out["_received"] = int(sum(received)) if received else None
    return out
