"""Метки «свежести»: новая, поднятая, пересозданная или давно висит.

hh показывает дату публикации, а она обновляется при каждом поднятии. Настоящая дата создания лежит рядом,
в данных страницы. Вакансия, пересозданная под новым номером, видна по истории: та же компания и почти тот же текст.
Метка — подсказка, а не доказательство: редкого специалиста тоже ищут месяцами."""
import re
import time
from functools import lru_cache

from . import db

DAY = 86400
NEW_DAYS = 7           # создана не раньше — «новая», даже если её уже поднимали
LONG_DAYS = 60         # создана раньше — «давно»
TWIN_GAP_DAYS = 3      # копии, созданные почти одновременно, — это разные города или места, а не пересоздание
TWIN_GAP_IDS = 100_000  # то же, если дата создания старой копии неизвестна: hh выдаёт около 35 тыс. номеров в день
TWIN_SIMILARITY = 0.85


@lru_cache(maxsize=4096)
def _shingles(text: str) -> frozenset:
    w = re.findall(r"\w+", text.lower())
    return frozenset(zip(w, w[1:], w[2:]))


def similar(a: str, b: str) -> bool:
    a, b = _shingles(a or ""), _shingles(b or "")
    if min(len(a), len(b)) < 30:  # слишком короткий текст совпадёт случайно
        return False
    return len(a & b) / len(a | b) >= TWIN_SIMILARITY


def _earlier(old: dict, new: dict) -> bool:
    if old.get("created_at") and new.get("created_at"):
        return new["created_at"] - old["created_at"] >= TWIN_GAP_DAYS * DAY
    try:
        return int(new["id"]) - int(old["id"]) >= TWIN_GAP_IDS
    except ValueError:
        return False


def mark(v: dict, history: list[dict], now: float | None = None) -> dict:
    """v — запись истории о вакансии, history — все записи той же компании. -> {mark, created_at, ..., twins}"""
    now = now or time.time()
    created, published = v.get("created_at"), v.get("published_at")
    twins = [h for h in history if h["id"] != v["id"] and (h.get("area") or "") == (v.get("area") or "")
             and _earlier(h, v) and similar(h.get("description"), v.get("description"))]
    age = (now - created) / DAY if created else None
    raised = bool(created and published and published - created >= DAY)
    if age is not None and age > LONG_DAYS:
        m = "long"
    elif twins:
        m = "recreated"
    elif age is not None and age <= NEW_DAYS:
        m = "new"
    elif raised:
        m = "raised"
    else:
        m = ""  # даты неизвестны или вакансия просто висит без поднятий
    return {"mark": m, "created_at": created, "published_at": published if raised else None,
            "responses": v.get("responses"), "twins": len(twins)}


def marks(vacancies: list[dict]) -> dict[str, dict]:
    """{id: метка} для вакансий из списка."""
    own = {h["id"]: h for h in db.seen_by("id", [v["id"] for v in vacancies])}
    by_company: dict[str, list[dict]] = {}
    for h in db.seen_by("company_key", [h["company_key"] for h in own.values()]):
        by_company.setdefault(h["company_key"], []).append(h)
    return {v["id"]: mark(own.get(v["id"], v), by_company.get(own.get(v["id"], {}).get("company_key"), [])) for v in vacancies}
