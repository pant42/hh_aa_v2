"""Агентский доступ: выгрузка вакансий для ИИ-агента и чтение его подборки (вкладка AI Help).

Файлы (все в data/agent/):
  vacancies.json — что смотреть: вакансии из списка в компактном виде (пишет система)
  picks.json     — что агент выбрал: top (5), medium (10), stretch (20) с объяснениями (пишет агент)
Резюме — config/resumes/*.md, пожелания — config/profile.toml. Инструкция для агента — AGENT.md.
"""
import json
import time

from . import db
from .config import DATA_DIR, ROOT, load_profile, load_resumes

AGENT_DIR = DATA_DIR / "agent"
VACANCIES_FILE = AGENT_DIR / "vacancies.json"
PICKS_FILE = AGENT_DIR / "picks.json"
GROUPS = {"top": 5, "medium": 10, "stretch": 20}  # сколько вакансий в каждой группе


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


def export_vacancies(statuses=("new", "shortlist", "ready", "needs_answers")) -> dict:
    """Пишет data/agent/vacancies.json и возвращает его содержимое."""
    rows = db.list_vacancies(list(statuses))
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
                if it.get("struck"):
                    item["struck"] = True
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


def strike_pick(vid: str, struck: bool) -> bool:
    """Вычеркнуть (struck=True) или вернуть вакансию в подборке. Из подборки она не пропадает:
    вычеркнутые не попадают в экспорт и в кнопки группы, но их можно вернуть."""
    p = load_picks()
    if not p or p.get("error"):
        return False
    found = False
    for g in GROUPS:
        for it in p.get(g) or []:
            if str(it.get("id")) == str(vid):
                if struck:
                    it["struck"] = True
                else:
                    it.pop("struck", None)
                found = True
    if found:
        PICKS_FILE.write_text(json.dumps(p, ensure_ascii=False, indent=1), encoding="utf-8")
    return found


def picks_with_vacancies() -> dict:
    """Подборка + свежие данные вакансий из базы — для вкладки AI Help."""
    p = load_picks()
    if not p or p.get("error"):
        return p
    out = {k: p.get(k) for k in ("summary", "by", "generated_at")}
    for g in GROUPS:
        items = []
        for it in p.get(g) or []:
            v = db.get_vacancy(it["id"])
            if v:
                items.append({**it, "vacancy": vacancy_card(v, desc_max=0)})
        out[g] = items
    return out


AGENT_MD_HINT = ROOT / "AGENT.md"
