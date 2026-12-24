"""Ответы на анкеты через нейронку (шаг 3 «Топ вакансий») и правило «вакансия готова к отклику».
   выгрузка = exports/pipeline_*.json: вакансии с вопросами анкеты и требованием к письму
   промпт   = config/промпт-обработка.txt + шаблон письма + резюме
   ответ    = JSON-массив (vacancyId, decision, reason, answers, letter)"""
import json
import re
import time

from . import db
from .config import CONFIG_DIR, ROOT, load_letter, load_profile, local_or_example, own_letter

EXPORT_DIR = ROOT / "exports"
PROMPT_FILE = CONFIG_DIR / "промпт-обработка.txt"


def _response_url(v) -> str:
    base = (v.get("url") or "https://hh.ru/vacancy/").split("/vacancy/")[0]
    return f"{base}/applicant/vacancy_response?vacancyId={v['id']}"


def to_pipeline_item(v: dict, description_max: int) -> dict:
    """Ровно поля hh-vacinfo toPipelineItem — промпт-обработка.txt и autoresponder2 понимают их без изменений."""
    qs = v.get("questions") or []
    status = v.get("questions_status") or ("collected" if qs else ("not_collected" if v.get("has_tests") else "none"))
    item = {
        "vacancyId": v["id"],
        "vacancyTitle": v.get("title"),
        "companyName": v.get("company"),
        "vacancyUrl": _response_url(v),
        "pageUrl": v.get("url"),
        "salary": v.get("salary_text") or "",
        "experience": v.get("experience") or "",
        "skills": v.get("skills") or [],
        "requirements": v.get("requirements") or [],
        "description": (v.get("description") or "")[:description_max],
        "hasQuestions": v.get("has_tests") if isinstance(v.get("has_tests"), bool) else (bool(v["has_tests"]) if v.get("has_tests") is not None else None),
        "questionsStatus": status,
        "answers": [{k: q[k] for k in ("question", "type", "options", "customOptions", "answer") if k in q} for q in qs],
        "decision": "",
        "score": None,
        "reason": "",
    }
    if v.get("letter_hint"):
        # Требование работодателя к сопроводительному письму (кодовое слово, первая строка и т.п.) — дословно из описания
        item["letterRequirement"] = v["letter_hint"]
    return item


def full_prompt() -> str:
    """промпт-обработка.txt (в конце — заголовок «МОЙ ШАБЛОН…») + текущее сопроводительное письмо."""
    text = local_or_example(PROMPT_FILE.name).read_text(encoding="utf-8").rstrip()
    if "ШАБЛОН СОПРОВОДИТЕЛЬНОГО ПИСЬМА" not in text:  # свой промпт без этого раздела — дописываем заголовок сами
        text += "\n\nМОЙ ШАБЛОН СОПРОВОДИТЕЛЬНОГО ПИСЬМА:"
    from .top import candidate_block  # резюме текстом: вложенный файл резюме чаты нередко не читают
    return text + "\n" + load_letter() + "\n\n" + "=" * 66 + "\n" + candidate_block() + "\n"


# Перед кавычками должно стоять «слово / фраза / со слов / напишите…» — иначе это название компании и т.п., а не код
_TOKEN_LEAD = re.compile(r"(слов\w*|фраз\w*|парол\w*|код\w*|строк\w*|строч\w*|напиш\w*|укаж\w*|добав\w*|вставь\w*|"
                         r"начн\w*|начин\w*|отклик\w*|письм\w*|сообщени\w*|сопроводительн\w*|word|phrase|with)\W{0,25}$", re.I)


def _required_tokens(hint: str) -> list[str]:
    """Что обязано быть в письме дословно: кодовое слово/фраза. Пусто — требование без конкретного текста."""
    hint = hint or ""
    toks = []
    for m in re.finditer(r"[«\"“]([^»\"”]{2,150})[»\"”]", hint):
        if _TOKEN_LEAD.search(hint[max(0, m.start() - 40):m.start()]):
            toks.append(m.group(1).strip(" .…"))
    # «слово — Жираф», «пароль: тест123», «кодовое слово для отклика – КОТ»
    # между ключевым словом и тире — только строчные слова («для отклика»), иначе «слово ОФИС — это» дало бы «это»
    # Только целые слова «слово/слова/фраза/фразу/пароль/word» («Условия», «одним словом» не в счёт)
    key = r"(?<![\w-])([Сс]лов[оа]|[Фф]раз[аеуы]|[Пп]арол[ьяе]|[Ww]ord|[Pp]assword)(?![\w-])"
    for m in re.finditer(key + r"((?:\s+[а-яёa-z]+){0,3})\s*[:—–-]+\s*([^\s«».,!?\"]{2,30})", hint):
        toks.append(m.group(3))
    # «слово БАНАН», «word PINEAPPLE» — без кавычек, заглавными
    toks += [m.group(2) for m in re.finditer(key + r"\s+([A-ZА-ЯЁ][A-ZА-ЯЁ0-9!-]{1,30})(?![\w-])", hint)]
    seen, out = set(), []
    for t in toks:
        if t and t.lower() not in seen:
            seen.add(t.lower())
            out.append(t)
    return out


# Частые просьбы, выполнение которых видно без нейронки: (о чём просят, как выглядит в письме, что написать в пометке)
_SUM = r"\d{2,3}[\s\u00a0.]?\d{3}(?![\d-])"
_ASKS = [
    (re.compile(r"зарплат|заработн\w*\s+плат|(?<![а-яё])з/?п(?![а-яё])|уров\w*\s+доход|желаем\w*\s+доход|salary", re.I),
     re.compile(_SUM + r"\s*(₽|р(?![а-яё])|руб|на\s+руки|net|gross)|\d{2,3}\s*(тыс|т\.?\s?р|[кk](?![а-яёa-z]))"
                r"|(?<![а-яё])(от|до|зарплат\w*|ожидани\w*)[^\d+]{0,15}" + _SUM, re.I), "сумма зарплаты"),
    (re.compile(r"телеграм|telegram|(?<![а-яё])тг(?![а-яё])", re.I), re.compile(r"(?<![\w.])@\w{4,}|t\.me/\w+", re.I), "ник в Telegram"),
]


def letter_problems(hint: str, letter: str) -> list[str]:
    """Чего не хватает в письме: кодовой фразы, суммы зарплаты, ника в Telegram."""
    norm = lambda s: re.sub(r"\s+", " ", s or "").strip().lower()
    return [t for t in _required_tokens(hint or "") if norm(t) not in norm(letter)] + [
        name for ask, done, name in _ASKS if ask.search(hint or "") and not done.search(letter or "")]


def build_export(ids: list[str]) -> list[dict]:
    """Пишет pipeline_<дата>[_partNofM].json в exports/ по [export] chunk (50) вакансий.
    Возвращает [{"name": файл, "count": вакансий в нём}] — по count сверяется, сколько нейронка обработала."""
    profile = load_profile()
    exp = profile.get("export", {})
    rows = [r for r in (db.get_vacancy(i) for i in ids) if r and r["status"] not in db.SENT_STATUSES]
    if not rows:
        raise ValueError("Нечего выгружать: нет вакансий")
    items = [to_pipeline_item(v, exp.get("description_max", 2500)) for v in rows]
    EXPORT_DIR.mkdir(exist_ok=True)
    stamp = time.strftime("%Y-%m-%d_%H%M")
    size = exp.get("chunk", 50) or len(items)
    parts = [items[i:i + size] for i in range(0, len(items), size)]
    names = []
    for n, part in enumerate(parts, 1):
        name = f"pipeline_{stamp}" + (f"_part{n}of{len(parts)}" if len(parts) > 1 else "") + ".json"
        (EXPORT_DIR / name).write_text(json.dumps(part, ensure_ascii=False, indent=2), encoding="utf-8")
        names.append({"name": name, "count": len(part)})
    with_q = sum(1 for it in items if it["answers"])
    db.log(f"Выгружено {len(items)} вакансий ({with_q} с вопросами) → {len(names)} файл(ов): "
           + ", ".join(f"{f['name']} ({f['count']})" for f in names)
           + ". Проверь, что нейронка обработала столько же — при больших файлах бывают потери", "success")
    return names


def extract_json(text: str):
    """Достаёт JSON из ответа модели: убирает ```json, берёт первый {...} или [...]."""
    t = re.sub(r"```(?:json)?", "", text).strip()
    for open_c, close_c in (("{", "}"), ("[", "]")):
        start, end = t.find(open_c), t.rfind(close_c)
        if start != -1 and end > start:
            try:
                return json.loads(t[start:end + 1])
            except ValueError:
                continue
    raise ValueError("В ответе нет корректного JSON")


def _last_complete_item_end(text: str) -> int:
    """Позиция после последней целиком законченной вакансии в массиве (как в autoresponder2)."""
    depth, in_str, esc, last = 0, False, False, -1
    for i, ch in enumerate(text):
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch in "{[":
            depth += 1
        elif ch in "}]":
            depth -= 1
            if depth == 1 and ch == "}":
                last = i + 1
    return last


def parse_answer_file(text: str) -> tuple[list, bool]:
    """Ответ модели: массив (формат autoresponder2) или {"results": [...]}. Терпит ```json и обрыв посередине."""
    t = text.replace("```json", "").replace("```", "")
    start_arr, start_obj = t.find("["), t.find("{")
    if start_obj != -1 and (start_arr == -1 or start_obj < start_arr):
        try:
            data = extract_json(t)
            if isinstance(data, dict) and isinstance(data.get("results"), list):
                return data["results"], False
        except ValueError:
            pass
    if start_arr == -1:
        raise ValueError("в файле нет JSON-массива")
    body = t[start_arr:]
    end = body.rfind("]")
    try:
        data = json.loads(body[:end + 1])
        if isinstance(data, list):
            return data, False
    except ValueError:
        pass
    cut = _last_complete_item_end(body)
    if cut < 0:
        raise ValueError("JSON не читается и в нём нет ни одной законченной вакансии")
    return json.loads(body[:cut] + "]"), True


def is_empty(a) -> bool:
    """Нет ответа: пусто или выбран «Свой вариант» без текста."""
    return a in ("", None, []) or (isinstance(a, dict) and not str(a.get("text", "")).strip())


def _norm(s) -> str:
    return " ".join(str(s or "").split()).lower()


def missing_answers(v: dict) -> list[dict]:
    """Обязательные вопросы без ответа. На hh обязательны все вопросы анкеты (кроме нераспознанных)."""
    return [q for q in v.get("questions") or [] if is_empty(q.get("answer")) and q.get("type") != "unknown"]


def letter_state(v: dict) -> str:
    """Письмо под требование ✉: "" — требования нет, default — своего письма нет, уйдёт общее,
    incomplete — своё есть, но требование не выполняет, ready — выполняет."""
    if not v.get("letter_hint"):
        return ""
    letter = own_letter(v.get("letter"))
    if not letter:
        return "default"
    return "incomplete" if letter_problems(v["letter_hint"], letter) else "ready"


def readiness(v: dict, any_letter: bool = False) -> tuple[str, str | None]:
    """Единое правило для всех мест (сбор, ответ нейронки, ручное заполнение, отклик) -> (статус, пометка).
    ready — можно откликаться; needs_answers — нет ответов на вопросы или письмо не выполняет требование ✉.
    any_letter=True — кандидат согласился отправить письмо как есть, даже если оно не выполняет требование."""
    if v.get("status") in db.SENT_STATUSES:
        return v["status"], v.get("apply_note")
    missing = missing_answers(v)
    if missing:
        return "needs_answers", f"нет ответа на {len(missing)} вопр."
    if not any_letter and letter_state(v) in ("default", "incomplete"):
        lost = letter_problems(v["letter_hint"], own_letter(v.get("letter")) or load_letter())
        return "needs_answers", "✉ письмо не выполняет требование работодателя" + (
            f": нет {', '.join('«' + t + '»' for t in lost)}" if lost else "")
    if v.get("has_tests") and not v.get("questions"):
        return "ready", "анкета соберётся при отклике"
    return "ready", None


def apply_result(text: str) -> dict:
    """Загружает ответ нейронки: ответы на вопросы и письма под требование ✉.
    Выдуманные id отбрасывает, название и ссылку берёт из базы, а не со слов модели."""
    items, truncated = parse_answer_file(text)
    st = {"vacancies": 0, "answers": 0, "ready": 0, "needs_answers": 0, "skip": 0,
          "unknown_ids": 0, "truncated": truncated, "letters": 0}
    for r in items:
        if not isinstance(r, dict):
            continue
        vid = str(r.get("vacancyId") or r.get("id") or "").strip()
        v = db.get_vacancy(vid) if vid.isdigit() else None
        if not v:
            st["unknown_ids"] += 1
            continue
        decision = str(r.get("decision") or "").strip().lower()
        if decision not in ("apply", "maybe", "skip"):
            continue  # загрузили саму выгрузку, а не ответ
        st["vacancies"] += 1
        upd = {"llm_summary": ("нейронка советует пропустить: " if decision == "skip" else "")
                              + str(r.get("reason") or "").strip() or None}
        st["skip"] += decision == "skip"

        # Ответы: по тексту вопроса или по index
        qs = v.get("questions") or []
        for a in r.get("answers") or []:
            if not isinstance(a, dict) or is_empty(a.get("answer")):
                continue
            q = next((x for x in qs if _norm(x["question"]) == _norm(a.get("question"))), None)
            if q is None and str(a.get("index", "")).isdigit() and int(a["index"]) < len(qs):
                q = qs[int(a["index"])]
            if q is None and a.get("question"):  # вопрос, которого не было в базе — добавляем
                q = {k: a[k] for k in ("question", "type", "options", "customOptions") if k in a}
                qs.append(q)
            if q is not None:
                q["answer"], q["answer_source"] = a["answer"], "нейронка"
                st["answers"] += 1
        if qs:
            upd["questions"] = qs
        # Требование ✉, которое нашла сама нейронка: берём, только если фраза действительно есть в описании
        found = r.get("letterRequirement")
        if not v.get("letter_hint") and isinstance(found, str) and found.strip():
            frag = re.sub(r"\s+", " ", found).strip(" .…\"«»")[:60].lower()
            if frag and frag in re.sub(r"\s+", " ", v.get("description") or "").lower():
                upd["letter_hint"] = found.strip()
        if isinstance(r.get("letter"), str) and r["letter"].strip():
            # письмо под требование работодателя; модель иногда пишет переносы как буквальные «\n»
            upd["letter"] = r["letter"].replace("\\n", "\n").strip()
            st["letters"] += 1
        v.update(upd)
        upd["status"], upd["apply_note"] = readiness(v)
        if upd["status"] in st:
            st[upd["status"]] += 1
        db.update_vacancy(v["id"], **upd)
    msg = (f"Ответы нейронки загружены: вакансий {st['vacancies']}, ответов на вопросы {st['answers']}; "
           f"готовы к отклику {st['ready']}, нужны ответы {st['needs_answers']}")
    if st["letters"]:
        msg += f"; писем под требование ✉: {st['letters']}"
    if st["skip"]:
        msg += f"; нейронка советует пропустить: {st['skip']}"
    if st["unknown_ids"]:
        msg += f"; выдуманных/чужих id отброшено {st['unknown_ids']}"
    if truncated:
        msg += "; файл оборван — взяты целые вакансии, остальное попроси у модели «дальше»"
    db.log(msg, "warn" if truncated or st["unknown_ids"] else "success")
    return st
