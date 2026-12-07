"""Прозрачный скоринг по правилам из profile.toml: каждое «+N / −N» попадает в разбор."""
import re

NDFL = 0.87  # «до вычета налогов» -> на руки


def parse_salary(text: str):
    """'от 150 000 до 200 000 ₽ за месяц, до вычета налогов' -> (130500, 174000) на руки. Не рубли -> (None, None)."""
    if not text:
        return None, None
    t = text.replace(" ", " ").replace("\xa0", " ").lower()
    if "₽" not in t and "руб" not in t:
        return None, None  # валюту не пересчитываем
    nums = [int(n.replace(" ", "")) for n in re.findall(r"\d[\d ]{2,}\d", t)]
    if not nums:
        return None, None
    k = NDFL if "до вычета" in t else 1.0
    lo = hi = None
    m_from = re.search(r"от\s*(\d[\d ]*\d)", t)
    m_to = re.search(r"до\s*(\d[\d ]*\d)", t)
    if m_from:
        lo = int(m_from.group(1).replace(" ", ""))
    if m_to:
        hi = int(m_to.group(1).replace(" ", ""))
    if lo is None and hi is None:
        lo = hi = nums[0]
    if "в час" in t or "за смену" in t:
        return None, None
    return (int(lo * k) if lo else None), (int(hi * k) if hi else None)


def _haystack(v: dict) -> str:
    parts = [v.get("title") or "", " ".join(v.get("skills") or []), " ".join(v.get("requirements") or []),
             v.get("description") or "", v.get("work_format") or ""]
    return " ".join(parts).lower()


def _has(word: str, text: str) -> bool:
    """Короткие латинские слова (api, sql, git) — по границе слова, остальное — подстрокой."""
    w = word.lower()
    if re.fullmatch(r"[a-z0-9#+/.]{1,6}", w):
        return re.search(rf"(?<![a-z0-9]){re.escape(w)}(?![a-z0-9])", text) is not None
    return w in text


def resume_match(v: dict, resumes: dict[str, str]):
    """Доля ключевых навыков вакансии, найденных в каждом резюме. -> (лучшее имя, {имя: доля}, совпавшие, не совпавшие)"""
    skills = [s for s in (v.get("skills") or []) if s.strip()]
    if not skills or not resumes:
        return None, {}, [], []
    best, best_share, best_hit = None, -1.0, []
    shares = {}
    for name, text in resumes.items():
        low = text.lower()
        hit = [s for s in skills if _has(s, low)]
        share = len(hit) / len(skills)
        shares[name] = round(share, 2)
        if share > best_share:
            best, best_share, best_hit = name, share, hit
    miss = [s for s in skills if s not in best_hit]
    return best, shares, best_hit, miss


def rule_score(v: dict, profile: dict, resumes: dict[str, str]) -> dict:
    sc = profile.get("scoring", {})
    me = profile.get("me", {})
    title = (v.get("title") or "").lower()
    hay = _haystack(v)
    br: list[list] = []  # [дельта, пояснение]

    for stop in sc.get("title_stop", []):
        if _has(stop, title):
            return {"rule_score": 0, "rule_breakdown": [[0, f"стоп-слово в названии: «{stop}»"]],
                    "skip_reason": f"стоп-слово «{stop}»"}

    score = sc.get("base", 40)
    br.append([score, "база"])

    for weights, text, cap, label in ((sc.get("title_weights", {}), title, sc.get("title_cap", 15), "в названии"),
                                      (sc.get("skill_weights", {}), hay, sc.get("skill_cap", 30), "навык")):
        plus, over = 0, []
        for word, w in weights.items():
            if not _has(word, text):
                continue
            if w > 0:
                w = max(0, min(w, cap - plus))  # плюсы — не больше потолка
                if not w:
                    over.append(word)
                    continue
                plus += w
            score += w
            br.append([w, f"{label} «{word}»"])
        if over:
            br.append([0, f"{label}: ещё {', '.join(over)} (сверх потолка {cap})"])

    exp = (v.get("experience") or "").lower()
    for key, w in sc.get("experience_weights", {}).items():
        if key.lower() in exp:
            score += w
            br.append([w, f"опыт: {v.get('experience')}"])
            break

    for key, w in sc.get("format_weights", {}).items():
        if key in hay:
            score += w
            br.append([w, f"формат: «{key}»"])
            break

    want = me.get("salary_min_net")
    lo, hi = v.get("salary_from_net"), v.get("salary_to_net")
    if want and (lo or hi):
        top = hi or lo
        if lo and lo >= want:
            score += 15; br.append([15, f"ЗП от {lo:,} на руки ≥ {want:,}".replace(",", " ")])
        elif top >= want:
            score += 8; br.append([8, f"ЗП до {top:,} покрывает {want:,}".replace(",", " ")])
        elif top >= want * 0.8:
            score -= 10; br.append([-10, f"ЗП до {top:,} немного ниже".replace(",", " ")])
        else:
            score -= 30; br.append([-30, f"ЗП до {top:,} сильно ниже".replace(",", " ")])
    elif want:
        br.append([0, "ЗП не указана"])

    best, shares, hit, miss = resume_match(v, resumes)
    if best is not None:
        bonus = round(sc.get("resume_match_max", 15) * shares[best])
        score += bonus
        br.append([bonus, f"резюме «{best}» покрывает {len(hit)}/{len(hit) + len(miss)} навыков"])

    score = max(0, min(100, int(score)))
    return {"rule_score": score, "rule_breakdown": br, "skip_reason": None, "resume_best": best,
            "resume_match": {"shares": shares, "hit": hit, "miss": miss}}


def final_score(v: dict, profile: dict) -> int:
    rs = v.get("rule_score") or 0
    if v.get("skip_reason"):
        return 0
    ls = v.get("llm_score")
    if ls is None:
        return rs
    w = profile.get("scoring", {}).get("llm_weight", 0.65)
    return int(round(rs * (1 - w) + ls * w))
