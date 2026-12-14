"""Обмен с нейронкой файлами — по схеме твоих скриптов:
   выгрузка  = pipeline_*.json, как «Для обработки (JSON)» в hh-vacinfo (toPipelineItem / exportPipeline)
   обработка = config/промпт-обработка.txt + файл(ы) в любом чате
   ответ     = JSON-массив, как для autoresponder2 (vacancyId, score, decision, reason, answers)"""
import json
import re
import time

from . import db, llm, scoring
from .config import CONFIG_DIR, ROOT, load_letter, load_profile, local_or_example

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
    from .agent import candidate_block  # резюме текстом: вложенный файл резюме чаты нередко не читают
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


def letter_problems(hint: str, letter: str) -> list[str]:
    norm = lambda s: re.sub(r"\s+", " ", s or "").strip().lower()
    return [t for t in _required_tokens(hint or "") if norm(t) not in norm(letter)]


def build_export(ids: list[str]) -> list[dict]:
    """Пишет pipeline_<дата>[_partNofM].json в exports/ по [export] chunk (50) вакансий.
    Возвращает [{"name": файл, "count": вакансий в нём}] — по count сверяется, сколько нейронка обработала."""
    profile = load_profile()
    exp = profile.get("export", {})
    rows = [r for r in (db.get_vacancy(i) for i in ids) if r and r["status"] not in ("applied", "responded_before")]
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
            data = llm.extract_json(t)
            if isinstance(data, dict) and isinstance(data.get("results"), list):
                return data["results"], False
        except llm.LLMError:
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


def _empty(a) -> bool:
    return a in ("", None, []) or (isinstance(a, dict) and not str(a.get("text", "")).strip())


def _norm(s) -> str:
    return " ".join(str(s or "").split()).lower()


def apply_result(text: str) -> dict:
    """Загружает ответ нейронки в базу. Выдуманные id отбрасывает, название/ссылку берёт из базы, а не со слов модели."""
    profile = load_profile()
    items, truncated = parse_answer_file(text)
    st = {"vacancies": 0, "apply": 0, "maybe": 0, "skip": 0, "answers": 0, "ready": 0, "needs_answers": 0,
          "unknown_ids": 0, "truncated": truncated, "unprocessed": 0, "letters": 0, "letter_missing": 0, "hints_found": 0}
    for r in items:
        if not isinstance(r, dict):
            continue
        vid = str(r.get("vacancyId") or r.get("id") or "").strip()
        v = db.get_vacancy(vid) if vid.isdigit() else None
        if not v:
            st["unknown_ids"] += 1
            continue
        decision = str(r.get("decision") or r.get("verdict") or "").strip().lower()
        if decision not in ("apply", "maybe", "skip"):
            st["unprocessed"] += 1  # загрузили сам pipeline, а не ответ — пропускаем
            continue
        st["vacancies"] += 1
        st[decision] += 1
        upd = {"llm_verdict": decision, "llm_summary": r.get("reason") or r.get("summary"),
               "llm_pros": r.get("pros") or [], "llm_cons": r.get("cons") or []}
        try:
            upd["llm_score"] = max(0, min(100, int(float(r.get("score")))))
        except (TypeError, ValueError):
            pass

        # Ответы: по тексту вопроса (формат autoresponder2) или по index
        qs = v.get("questions") or []
        for a in r.get("answers") or []:
            if not isinstance(a, dict) or _empty(a.get("answer")):
                continue
            q = next((x for x in qs if _norm(x["question"]) == _norm(a.get("question"))), None)
            if q is None and str(a.get("index", "")).isdigit() and int(a["index"]) < len(qs):
                q = qs[int(a["index"])]
            if q is None and a.get("question"):  # вопрос, которого не было в базе (собран не нами) — добавляем
                q = {k: a[k] for k in ("question", "type", "options", "customOptions") if k in a}
                qs.append(q)
            if q is not None:
                q["answer"], q["answer_source"] = a["answer"], "нейронка"
                st["answers"] += 1
        if qs:
            upd["questions"] = qs
        # Требование, которое нашла сама нейронка (детектор его не знал) — запоминаем, дальше оно проверяется как обычное.
        # Берём, только если такая фраза действительно есть в описании: выдуманное нейронкой не принимаем
        found = r.get("letterRequirement")
        if not v.get("letter_hint") and isinstance(found, str) and found.strip():
            frag = re.sub(r"\s+", " ", found).strip(" .…\"«»")[:60].lower()
            if frag and frag in re.sub(r"\s+", " ", v.get("description") or "").lower():
                upd["letter_hint"] = v["letter_hint"] = found.strip()
                st["hints_found"] += 1
        if isinstance(r.get("letter"), str) and r["letter"].strip():
            # письмо под требование работодателя; модель иногда пишет переносы как буквальные «\n»
            upd["letter"] = r["letter"].replace("\\n", "\n").strip()
            st["letters"] += 1

        if v["status"] in ("new", "shortlist", "needs_answers", "failed", "hidden"):
            if decision == "skip":
                upd["status"], upd["apply_note"] = "hidden", "нейронка: skip"
            elif decision == "apply":
                missing = [q for q in qs if _empty(q.get("answer")) and q.get("type") != "unknown"]
                upd["status"] = "needs_answers" if missing else "ready"
                upd["apply_note"] = f"без ответа: {len(missing)}" if missing else (
                    "анкета соберётся при отклике" if v.get("has_tests") and not qs else None)
                # Своё письмо храним только если нейронка его написала; иначе при отклике уйдёт текущий общий шаблон
                cur_letter = upd.get("letter") or v.get("letter") or load_letter()
                if v.get("letter_hint"):
                    lost = letter_problems(v["letter_hint"], cur_letter)
                    if lost or cur_letter.strip() == load_letter().strip():
                        # Требование не выполнено — на «Отклики» со статусом «нужны ответы», чтобы поправить письмо
                        upd["status"] = "needs_answers"
                        upd["apply_note"] = "✉ письмо не выполняет требование работодателя" + (
                            f": нет {', '.join('«' + t + '»' for t in lost)}" if lost else "")
                        st["letter_missing"] += 1
                st[upd["status"]] += 1
        v.update(upd)
        upd["final_score"] = scoring.final_score(v, profile)
        db.update_vacancy(v["id"], **upd)
    msg = (f"Ответ нейронки: apply {st['apply']}, maybe {st['maybe']}, skip {st['skip']}; ответов на вопросы {st['answers']}; "
           f"готовы к отклику {st['ready']}, нужны ответы {st['needs_answers']}")
    if st["letters"]:
        msg += f"; писем под требование ✉: {st['letters']}"
    if st["hints_found"]:
        msg += f"; нейронка нашла новых требований ✉: {st['hints_found']}"
    if st["letter_missing"]:
        msg += f"; ✉ требование к письму не выполнено: {st['letter_missing']} (смотри «Отклики»)"
    if st["unknown_ids"]:
        msg += f"; выдуманных/чужих id отброшено {st['unknown_ids']}"
    if truncated:
        msg += "; файл оборван — взяты целые вакансии, остальное попроси у модели «дальше»"
    db.log(msg, "warn" if truncated or st["unknown_ids"] else "success")
    return st
