"""Бесплатные нейронки через OpenAI-совместимый API (Gemini / Groq / OpenRouter / Ollama) + ручной режим."""
import json
import re
import urllib.error
import urllib.request

from .config import load_secrets


class LLMError(Exception):
    pass


def provider_info(profile: dict):
    llm = profile.get("llm", {})
    name = llm.get("provider", "manual")
    conf = llm.get("providers", {}).get(name, {})
    return name, conf


def chat(profile: dict, system: str, user: str, temperature: float = 0.2) -> str:
    name, conf = provider_info(profile)
    if name == "manual" or not conf:
        raise LLMError("manual")
    key = load_secrets().get(name, "")
    if name != "ollama" and not key:
        raise LLMError(f"Нет ключа для «{name}» в config/secrets.toml")
    body = json.dumps({
        "model": conf["model"],
        "temperature": temperature,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
    }).encode()
    req = urllib.request.Request(conf["base_url"].rstrip("/") + "/chat/completions", data=body, method="POST",
                                 headers={"Content-Type": "application/json", "Authorization": f"Bearer {key or 'ollama'}"})
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            data = json.load(r)
    except urllib.error.HTTPError as e:
        raise LLMError(f"{name}: HTTP {e.code} {e.read()[:300].decode('utf-8', 'ignore')}")
    except OSError as e:
        raise LLMError(f"{name}: {e}")
    try:
        return data["choices"][0]["message"]["content"]
    except (KeyError, IndexError):
        raise LLMError(f"{name}: странный ответ {str(data)[:300]}")


def extract_json(text: str):
    """Достаёт JSON из ответа модели: убирает ```json, берёт первый {...} или [...]."""
    t = re.sub(r"```(?:json)?", "", text).strip()
    for open_c, close_c in (("{", "}"), ("[", "]")):
        start = t.find(open_c)
        end = t.rfind(close_c)
        if start != -1 and end > start:
            try:
                return json.loads(t[start:end + 1])
            except ValueError:
                continue
    raise LLMError("В ответе нет корректного JSON")


# ============================================================
#  ПРОМПТЫ
# ============================================================
def _candidate_block(profile, resumes):
    me = profile.get("me", {})
    res = "\n\n".join(f"### Резюме «{n}»\n{t.strip()}" for n, t in resumes.items())
    return (f"Пожелания кандидата: зарплата от {me.get('salary_min_net')} ₽ на руки, опыт {me.get('experience_years')}+ лет, "
            f"город {me.get('city')}.\n\n{res}")


SCORE_SYSTEM = (
    "Ты помогаешь кандидату выбрать вакансии на hh.ru. Оцени, насколько каждая вакансия подходит ИМЕННО ему "
    "по резюме и пожеланиям. Будь честен: не завышай. Не додумывай того, чего нет в тексте. Отвечай только JSON."
)


def score_prompt(profile, resumes, vacancies) -> str:
    items = []
    for v in vacancies:
        items.append({
            "id": v["id"], "title": v.get("title"), "company": v.get("company"), "salary": v.get("salary_text"),
            "experience": v.get("experience"), "format": v.get("work_format"), "skills": v.get("skills") or [],
            "description": (v.get("description") or "")[:1500],
        })
    return (
        _candidate_block(profile, resumes)
        + "\n\nВакансии:\n" + json.dumps(items, ensure_ascii=False)
        + "\n\nВерни JSON строго такого вида, по одному элементу на КАЖДУЮ вакансию, id копируй как есть:\n"
          '{"results":[{"id":"...","score":0-100,"verdict":"apply|maybe|skip","resume":"имя лучшего резюме",'
          '"summary":"одна фраза по-русски","pros":["что совпадает"],"cons":["что не совпадает или риски"]}]}'
    )


ANSWER_SYSTEM = (
    "Ты заполняешь анкету работодателя на hh.ru от имени кандидата. Отвечай коротко, по-человечески, от первого лица, "
    "строго по правилам кандидата и его резюме. Ничего не выдумывай про опыт, которого нет в резюме. Отвечай только JSON."
)


def answers_prompt(profile, resume_text, vacancy, questions) -> str:
    rules = profile.get("answers", {}).get("rules", "")
    qs = [{"index": i, "question": q["question"], "type": q.get("type"), "options": q.get("options"),
           "customOptions": q.get("customOptions")} for i, q in enumerate(questions)]
    return (
        f"Правила кандидата:\n{rules}\n\nРезюме:\n{resume_text}\n\n"
        f"Вакансия: {vacancy.get('title')} — {vacancy.get('company')}\n{(vacancy.get('description') or '')[:1200]}\n\n"
        f"Вопросы:\n{json.dumps(qs, ensure_ascii=False)}\n\n"
        "Формат answer строго по type:\n"
        "- radio: строка, ровно один вариант из options дословно\n"
        "- checkbox: массив строк из options дословно\n"
        "- если подходящего варианта нет и есть customOptions: объект {\"option\": \"<вариант из customOptions дословно>\", \"text\": \"<непустой текст>\"}\n"
        "- textarea / input: непустая строка\n"
        "- unknown: \"\"\n"
        'Верни JSON: {"answers":[{"index":0,"answer":...}]}'
    )


LETTER_SYSTEM = "Ты редактируешь сопроводительное письмо кандидата под конкретную вакансию. Отвечай только текстом письма."


def letter_prompt(template, vacancy) -> str:
    return (
        f"Шаблон письма:\n{template}\n\nВакансия: {vacancy.get('title')} — {vacancy.get('company')}\n"
        f"Навыки: {', '.join(vacancy.get('skills') or [])}\n{(vacancy.get('description') or '')[:1200]}\n\n"
        "Перепиши письмо: та же длина и тон, подпись и контакты без изменений, добавь 1-2 фразы о самом релевантном "
        "опыте под эту вакансию. Не выдумывай опыт, которого нет в шаблоне. Без длинных тире."
    )
