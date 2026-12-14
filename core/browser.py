"""Твой браузер под управлением Playwright: отдельный профиль в data/browser-profile, вход делаешь сам один раз.
Все обращения к hh идут изнутри вкладки hh.ru (fetch с твоими куками), как в hh-vacinfo."""
import subprocess
import time
from urllib.parse import urlsplit

from playwright.sync_api import Error as PWError
from playwright.sync_api import sync_playwright

from .config import DATA_DIR, ROOT

JS_DIR = ROOT / "browser"
PROFILE_DIR = DATA_DIR / "browser-profile"
SCRIPTS = [(JS_DIR / n).read_text(encoding="utf-8") for n in ("hh-common.js", "collect.js", "apply.js", "chats.js")]


class Browser:
    def __init__(self):
        self._pw = None
        self.ctx = None
        self.page = None       # рабочая вкладка: фоновые fetch-запросы
        self.host = "hh.ru"

    @property
    def is_open(self) -> bool:
        """Быстрая проверка для дашборда (без обращения к браузеру — её зовут из другого потока)."""
        try:
            return self.ctx is not None and self.page is not None and not self.page.is_closed()
        except PWError:
            return False

    def alive(self) -> bool:
        """Честная проверка из рабочего потока: Playwright узнаёт о закрытых окнах, только когда к нему обращаются."""
        if self.ctx is None:
            return False
        try:
            pages = [pg for pg in self.ctx.pages if not pg.is_closed()]
            if not pages:
                return False  # все окна закрыты — Chrome висит без окон, перезапускаем
            if self.page is None or self.page.is_closed():
                self.page = pages[0]
            self.page.evaluate("1")
            return True
        except Exception:
            return False

    def show(self):
        """Вытащить окно браузера на передний план (если свёрнуто или под другими окнами)."""
        try:
            self.page.bring_to_front()
            cdp = self.ctx.new_cdp_session(self.page)
            wid = cdp.send("Browser.getWindowForTarget")["windowId"]
            cdp.send("Browser.setWindowBounds", {"windowId": wid, "bounds": {"windowState": "minimized"}})
            cdp.send("Browser.setWindowBounds", {"windowId": wid, "bounds": {"windowState": "maximized"}})
            cdp.detach()
        except Exception:
            pass

    def open(self, host: str = "hh.ru"):
        self.host = host
        if self.alive():
            self.show()
            return
        self.close()
        _kill_orphans()  # Chrome без окон от прошлого запуска держит профиль — второй не стартует
        self._pw = sync_playwright().start()
        args = dict(user_data_dir=str(PROFILE_DIR), headless=False, locale="ru-RU",
                    viewport=None, args=["--disable-blink-features=AutomationControlled", "--start-maximized"],
                    ignore_default_args=["--enable-automation"])
        last = None
        for channel in ("chrome", "msedge", None):  # установленный Chrome, иначе Edge, иначе Chromium Playwright
            try:
                self.ctx = self._pw.chromium.launch_persistent_context(channel=channel, **args) if channel                     else self._pw.chromium.launch_persistent_context(**args)
                break
            except PWError as e:
                last = e
        if self.ctx is None:
            self.close()
            raise RuntimeError(f"Не удалось запустить браузер: {str(last)[:500]}")
        # Скрипты подхватываются на каждой странице hh автоматически
        for s in SCRIPTS:
            self.ctx.add_init_script(s)
        self.page = self.ctx.pages[0] if self.ctx.pages else self.ctx.new_page()
        self.goto(f"https://{host}/")
        self.show()

    def close(self):
        try:
            if self.ctx:
                self.ctx.close()
            if self._pw:
                self._pw.stop()
        except Exception:
            pass
        self._pw = self.ctx = self.page = None

    def goto(self, url: str, page=None):
        page = page or self.page
        page.goto(url, wait_until="domcontentloaded", timeout=60000)
        self.ensure_scripts(page)

    def ensure_scripts(self, page=None):
        page = page or self.page
        page.wait_for_load_state("domcontentloaded")
        if not page.evaluate("() => !!(window.HHCommon && window.HHCollect && window.HHApply && window.HHChats)"):
            for s in SCRIPTS:
                page.add_script_tag(content=s)

    def ensure_hh(self):
        """Рабочая вкладка должна стоять на hh — иначе fetch уйдёт без кук."""
        if not self.alive():
            self.open(self.host)
        # Точное совпадение хоста: fetch из account.hh.ru / spb.hh.ru на hh.ru — кросс-доменный, CORS даёт «Failed to fetch»
        if urlsplit(self.page.url or "").hostname != self.host:
            self.goto(f"https://{self.host}/")
        self.ensure_scripts()

    def call(self, expr: str, arg=None, page=None):
        """Вызов window.HHCollect / HHApply в странице."""
        page = page or self.page
        self.ensure_scripts(page)
        return page.evaluate(expr, arg)

    def logged_in(self) -> bool:
        try:
            self.ensure_hh()
            return bool(self.call("() => HHCollect.isLoggedIn()"))
        except PWError:
            return False

    def new_tab(self):
        return self.ctx.new_page()

    def wait(self, seconds: float):
        # Пауза, при которой браузер продолжает обрабатывать события
        if self.page and not self.page.is_closed():
            self.page.wait_for_timeout(int(seconds * 1000))
        else:
            time.sleep(seconds)


def _kill_orphans():
    """Закрывает только Chrome/Edge, запущенные с НАШИМ профилем data/browser-profile (твой обычный Chrome не трогаем)."""
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' OR Name='msedge.exe'\" | "
          f"Where-Object {{ $_.CommandLine -like '*{PROFILE_DIR}*' }} | "
          "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    try:
        subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, timeout=20)
        time.sleep(1)
    except Exception:
        pass
