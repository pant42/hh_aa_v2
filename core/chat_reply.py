"""Ответы работодателям в чатах через нейронку (вкладка «Чаты» → «Скачать для ответов» / «Загрузить ответы»).
   выгрузка = exports/chats_*.json: чаты «ждут тебя» с перепиской и вариантами ответа
   промпт   = config/промпт-чаты.txt (или .example) + мои правила ответов + резюме
   ответ    = {"replies": [{"id", "option", "reply", "note"}]}"""
import json
import time

from . import db
from .config import CONFIG_DIR, load_profile, local_or_example
from .exchange import EXPORT_DIR, extract_json

PROMPT_FILE = CONFIG_DIR / "промпт-чаты.txt"
WAITING = ("invite", "question", "unknown")


def waiting_chats() -> list[dict]:
    """Чаты, где ждут ответа кандидата: приглашения, вопросы, непонятное — и не закрытые."""
    return [c for c in db.chats_list() if c["kind"] in WAITING and not c.get("closed_at")]


def prompt() -> str:
    from .top import candidate_block  # резюме текстом: вложенный файл чаты нередко не читают
    text = local_or_example(PROMPT_FILE.name).read_text(encoding="utf-8").rstrip()
    rules = str(load_profile().get("answers", {}).get("rules", "")).strip()
    if rules:
        text += "\n\nМОИ ПРАВИЛА ОТВЕТОВ (важнее общих правил выше):\n" + rules
    return text + "\n\n" + candidate_block() + "\n"


def build_export(ids: list[str] | None = None) -> list[dict]:
    want = set(map(str, ids or []))
    chats = [c for c in waiting_chats() if not want or c["id"] in want]
    if not chats:
        raise ValueError("Нет чатов, где ждут ответа: сначала «Проверить чаты»")
    items = []
    for c in chats:
        thread = c.get("thread") or [{"me": False, "text": c.get("message") or ""}]
        items.append({k: v for k, v in {
            "id": c["id"], "company": c.get("company"), "vacancy": c.get("title"), "kind": c.get("kind"),
            "messages": [{"me": bool(m.get("me")), "text": m.get("text", "")} for m in thread][-15:],
            "options": c.get("options") or [],
            "full_thread": bool(c.get("thread")),
        }.items() if v not in (None, "")})
    EXPORT_DIR.mkdir(exist_ok=True)
    name = f"chats_{time.strftime('%Y-%m-%d_%H%M')}.json"
    (EXPORT_DIR / name).write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
    no_thread = sum(not c.get("thread") for c in chats)
    db.log(f"Чаты: выгружено {len(items)} для ответов → {name}"
           + (f". У {no_thread} переписка не прочитана — в файле только последнее сообщение" if no_thread else ""), "success")
    return [{"name": name, "count": len(items)}]


def import_replies(texts: list[str], by: str = "нейронка") -> dict:
    """Раскладывает ответы нейронки по чатам. option берётся, только если он есть среди вариантов чата."""
    known = {c["id"]: c for c in db.chats_list()}
    saved = unknown = bad_option = 0
    for t in texts:
        doc = extract_json(t)
        items = doc.get("replies", []) if isinstance(doc, dict) else doc if isinstance(doc, list) else []
        for it in items:
            cid = str(it.get("id", "")).strip()
            if cid not in known:
                unknown += 1
                continue
            opt = str(it.get("option") or "").strip()
            if opt and opt not in (known[cid].get("options") or []):
                bad_option += 1
                opt = ""
            reply = str(it.get("reply") or "").strip()
            if not reply and not opt:
                continue
            db.chat_reply(cid, reply, opt, by)
            saved += 1
    db.log(f"Чаты: загружено ответов {saved}" + (f", чужих id {unknown}" if unknown else "")
           + (f", вариантов не из списка {bad_option}" if bad_option else ""), "success")
    return {"saved": saved, "unknown": unknown, "bad_option": bad_option}
