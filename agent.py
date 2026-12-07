"""Командная строка для ИИ-агента (или человека). Дашборд для этого запускать не нужно.

  python agent.py export          — обновить data/agent/vacancies.json (вакансии для оценки)
  python agent.py picks FILE.json — проверить и сохранить подборку агента в data/agent/picks.json
  python agent.py show            — показать текущую подборку

Подробно — в AGENT.md.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

from core import agent  # noqa: E402

if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "help"
    if cmd == "export":
        doc = agent.export_vacancies()
        print(f"Готово: {doc['count']} вакансий → {agent.VACANCIES_FILE}")
    elif cmd == "picks" and len(sys.argv) > 2:
        res = agent.save_picks(json.loads(Path(sys.argv[2]).read_text(encoding="utf-8")))
        print(f"Сохранено в {agent.PICKS_FILE}: {res['saved']}"
              + (f"; отброшены неизвестные id: {res['dropped_ids']}" if res["dropped_ids"] else ""))
    elif cmd == "show":
        p = agent.picks_with_vacancies()
        if not p:
            print("Подборки пока нет")
        for g, n in agent.GROUPS.items():
            print(f"\n== {g} ({len(p.get(g) or [])} из {n})")
            for it in p.get(g) or []:
                v = it["vacancy"]
                print(f"  {v['title']} — {v['company']} | {v['salary']} | {it['why']}")
    else:
        print(__doc__)
