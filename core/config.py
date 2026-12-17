"""Загрузка профиля, резюме и письма из папки config/."""
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG_DIR = ROOT / "config"
DATA_DIR = ROOT / "data"
DATA_DIR.mkdir(exist_ok=True)


def local_or_example(name: str):
    """Личный файл (не в git), а если его нет — обезличенный пример: profile.toml -> profile.example.toml."""
    f = CONFIG_DIR / name
    if f.exists():
        return f
    stem, dot, ext = name.rpartition(".")
    return CONFIG_DIR / f"{stem}.example.{ext}"


def load_profile() -> dict:
    with open(local_or_example("profile.toml"), "rb") as f:
        return tomllib.load(f)


def load_resumes() -> dict[str, str]:
    """{имя файла без .md: текст}"""
    folder = CONFIG_DIR / "resumes"
    folder.mkdir(exist_ok=True)
    return {p.stem: p.read_text(encoding="utf-8") for p in sorted(folder.glob("*.md"))}


def load_letter() -> str:
    # свежий клон: шаблон-пример; своё письмо сохраняется кнопкой «Сопроводительное письмо» в cover_letter.txt
    return local_or_example("cover_letter.txt").read_text(encoding="utf-8").strip()


def save_letter(text: str):
    """Общее сопроводительное письмо (редактируется в дашборде кнопкой «Сопроводительное письмо»)."""
    (CONFIG_DIR / "cover_letter.txt").write_text(text.strip() + "\n", encoding="utf-8")


def own_letter(letter, template: str | None = None):
    """Своё письмо вакансии или None, если это просто общий шаблон (тогда при отклике берётся текущий шаблон)."""
    if not letter or not str(letter).strip():
        return None
    return None if str(letter).strip() == (template if template is not None else load_letter()).strip() else str(letter).strip()
