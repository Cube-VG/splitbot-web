"""End-to-end browser test for the Mini App, pay page and Apps Script API.

The Mini App is loaded from http://127.0.0.1:PORT while its API is
http://localhost:PORT/exec, so every API call is cross-origin and goes through
the Apps Script emulation in scripts/local-server.js (302 to an echo URL, no
CORS preflight support). telegram-web-app.js is replaced by a stub so runs are
hermetic: it injects signed initData and themes, and records MainButton,
BackButton, haptics and tg.openLink calls.

Run: python3 test/ui-playwright.py
Screenshots: /tmp/miniapp-shots (screens; the app is always light) and
/tmp/miniapp-shots/states (one per implicit state). Override with SHOTS_DIR.
"""
import json
import os
import socket
import subprocess
import time
import urllib.parse
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SHOTS = Path(os.environ.get("SHOTS_DIR", "/tmp/miniapp-shots"))
STATES = SHOTS / "states"
STATES.mkdir(parents=True, exist_ok=True)
TOKEN = "123456:LOCAL_TEST_TOKEN"
GID = "-100999"
EMPTY_GID = "-100777"
MOBILE = {"width": 390, "height": 844}

TG_STUB = r"""
(function () {
  var cfg = window.__TG_CFG || {};
  var initData = cfg.initData || '';
  var unsafe = {};
  if (initData) {
    var p = new URLSearchParams(initData);
    unsafe = { user: JSON.parse(p.get('user') || 'null'), auth_date: p.get('auth_date'), start_param: p.get('start_param') || undefined };
  }
  var theme = cfg.theme || {};
  Object.keys(theme).forEach(function (k) {
    document.documentElement.style.setProperty('--tg-theme-' + k.replace(/_/g, '-'), theme[k]);
  });
  var log = window.__tg = { opened: [], haptics: [], main: { text: '', visible: false }, back: false, header: [], closed: false, handlers: {} };
  window.__tgOpened = log.opened;
  var mainCb = null, backCb = null;
  var version = cfg.version || '8.0';
  function atLeast(v) {
    var a = version.split('.').map(Number), b = String(v).split('.').map(Number);
    for (var i = 0; i < Math.max(a.length, b.length); i++) {
      var x = a[i] || 0, y = b[i] || 0;
      if (x !== y) return x > y;
    }
    return true;
  }
  window.Telegram = { WebApp: {
    initData: initData, initDataUnsafe: unsafe, colorScheme: cfg.dark ? 'dark' : 'light', themeParams: theme, version: version,
    isVersionAtLeast: atLeast,
    ready: function () {}, expand: function () {}, close: function () { log.closed = true; },
    disableVerticalSwipes: function () {}, setBackgroundColor: function () {}, setBottomBarColor: function () {},
    setHeaderColor: function (c) { log.header.push(c); },
    onEvent: function (name, fn) { (log.handlers[name] = log.handlers[name] || []).push(fn); },
    openLink: function (u) { log.opened.push(u); },
    openTelegramLink: function (u) { log.opened.push(u); },
    MainButton: {
      setParams: function (o) { if ('text' in o) log.main.text = o.text; if ('is_visible' in o) log.main.visible = o.is_visible; return this; },
      hide: function () { log.main.visible = false; return this; },
      show: function () { log.main.visible = true; return this; },
      onClick: function (fn) { mainCb = fn; }
    },
    BackButton: {
      show: function () { log.back = true; }, hide: function () { log.back = false; },
      onClick: function (fn) { backCb = fn; }
    },
    HapticFeedback: {
      impactOccurred: function (s) { log.haptics.push('impact:' + s); },
      notificationOccurred: function (t) { log.haptics.push('notify:' + t); },
      selectionChanged: function () { log.haptics.push('select'); }
    }
  } };
  window.__tgMain = function () { if (mainCb) mainCb(); };
  window.__tgBack = function () { if (backCb) backCb(); };
  window.__tgEmit = function (name, arg) { (log.handlers[name] || []).forEach(function (f) { f(arg || {}); }); };
})();
"""

DARK_THEME = {
    "bg_color": "#17212b", "secondary_bg_color": "#232e3c", "section_bg_color": "#17212b", "text_color": "#f5f5f5",
    "hint_color": "#708499", "link_color": "#6ab3f3", "button_color": "#5288c1", "button_text_color": "#ffffff",
    "accent_text_color": "#6ab2f2", "section_header_text_color": "#6ab3f3",
}
LIGHT_THEME = {
    "bg_color": "#ffffff", "secondary_bg_color": "#f0f0f0", "section_bg_color": "#ffffff", "text_color": "#000000",
    "hint_color": "#999999", "link_color": "#2481cc", "button_color": "#2481cc", "button_text_color": "#ffffff",
    "accent_text_color": "#2481cc", "section_header_text_color": "#6d6d72",
}


def wide_png(w, h):
    """A plain landscape PNG, standing in for a phone photo."""
    import struct
    import zlib
    rows = b"".join(b"\x00" + bytes(v for x in range(w) for v in (x * 255 // w, y * 255 // h, 140)) for y in range(h))
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for_server(url, timeout=8.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.0) as resp:
                if resp.status == 200:
                    return
        except Exception:
            time.sleep(0.15)
    raise RuntimeError(f"Server did not become ready at {url}")


def signed_init_data(user_id, name, start_param=None):
    params = {"auth_date": str(int(time.time())), "query_id": f"AAQ{user_id}", "user": json.dumps({"id": user_id, "first_name": name})}
    if start_param:
        params["start_param"] = start_param
    js = f"console.log(require('./gas-lib/09_Telegram.js').signInitData({json.dumps(params)}, {json.dumps(TOKEN)}))"
    return subprocess.check_output(["node", "-e", js], cwd=str(ROOT), text=True).strip()


def text(page, sel):
    return page.text_content(sel) or ""


def wait_text(page, sel, needle, timeout=10000):
    page.wait_for_function(
        "([s, n]) => { const el = document.querySelector(s); return el && el.textContent.includes(n); }",
        arg=[sel, needle], timeout=timeout,
    )


def wait_open(page, sel):
    page.wait_for_selector(f"{sel}[open]")


def wait_closed(page, sel):
    page.wait_for_function("(s) => !document.querySelector(s).open", arg=sel)


def is_open(page, sel):
    return page.evaluate("(s) => document.querySelector(s).open", sel)


def tg(page):
    return page.evaluate("window.__tg")


def tg_main(page):
    page.evaluate("window.__tgMain()")


def more(page, sel):
    """Balances, Totals, Activity and Search sit in the More menu."""
    page.click("#more-btn")
    wait_open(page, "#sheet-more")
    page.click(sel)
    wait_closed(page, "#sheet-more")


def tg_back(page):
    page.evaluate("window.__tgBack()")


def feed_row(page, needle):
    return page.locator(".feed-row", has_text=needle)


def wait_row_saved(page, needle):
    page.wait_for_function(
        "(n) => { const r = [...document.querySelectorAll('.feed-row')].find((b) => b.textContent.includes(n));"
        " return r && !r.hasAttribute('aria-disabled') && !/Saving:|Not sent yet/.test(r.textContent); }",
        arg=needle,
    )


def wait_row_gone(page, needle):
    page.wait_for_function("(n) => ![...document.querySelectorAll('.feed-row')].some((b) => b.textContent.includes(n))", arg=needle)


def assert_no_overflow(page, label):
    sw = page.evaluate("document.documentElement.scrollWidth")
    vw = page.evaluate("window.innerWidth")
    assert sw <= vw, f"{label}: horizontal overflow at {vw}px (scrollWidth {sw})"


def contrast(page, sel):
    """WCAG contrast ratio between an element's text colour and the nearest opaque background."""
    return page.evaluate(
        """(sel) => {
          const el = document.querySelector(sel);
          const parse = (c) => c.match(/\\d+(\\.\\d+)?/g).map(Number);
          const lum = ([r, g, b]) => {
            const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
            return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
          };
          let bgEl = el, bg;
          while (bgEl) {
            const c = parse(getComputedStyle(bgEl).backgroundColor);
            if (c.length < 4 || c[3] > 0.9) { bg = c; break; }
            bgEl = bgEl.parentElement;
          }
          const a = lum(parse(getComputedStyle(el).color)), b = lum(bg || [255, 255, 255]);
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        }""",
        sel,
    )


def poll(page, fn, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if fn():
            return
        page.wait_for_timeout(30)
    raise AssertionError("condition not met in time")


def big_group_state():
    """24 people, 240 expenses over 8 months: the 'large group' state (totals left to the app)."""
    members = [{"id": f"m{i}", "name": f"Member {i}" if i != 7 else "Alexandria Konstantinopoulou-Venkataraman", "upi_id": ""} for i in range(1, 25)]
    expenses = []
    seed = 7
    base = int(time.time() * 1000)
    for k in range(240):
        seed = (seed * 1103515245 + 12345) % (2 ** 31)
        payer = members[seed % 24]["id"]
        size = 2 + seed % 10
        ids = [members[(seed // 7 + j * 5) % 24]["id"] for j in range(size)]
        ids = list(dict.fromkeys(ids))
        amount = (seed % 500000) + 5000
        each = amount // len(ids)
        shares = {i: each for i in ids}
        shares[ids[0]] += amount - each * len(ids)
        expenses.append({
            "event_id": f"big{k}", "ts": base - k * 86400000, "desc": f"Expense {k} " + ["dinner", "cab", "hotel", "beer", "wifi", "tickets"][k % 6],
            "category": ["food", "travel", "stay", "drinks", "bills", "general"][k % 6], "amount_paise": amount,
            "orig_amount_paise": amount, "orig_currency": "INR", "fx_rate": 1, "payer_id": payer, "shares": shares,
            "split_mode": "custom", "source": "text", "from_kitty": False,
        })
    return {
        "ok": True, "group_id": "-100555", "actor_id": "m1", "pay_page_url": "",
        "settings": {"title": "College reunion 2026", "simplify": True, "base_currency": "INR", "budget_paise": 0},
        "members": members, "expenses": expenses, "payments": [],
        "kitty": {"perMember": {}, "holder_id": "", "total_in_paise": 0, "total_spent_paise": 0, "balance_paise": 0},
        "bills": [], "recurring": [], "cross_group": {},
    }


def main():
    port = find_free_port()
    page_base = f"http://127.0.0.1:{port}"
    api = f"http://localhost:{port}/exec"  # different origin from the page, like script.google.com

    server_proc = subprocess.Popen(
        ["node", "-e", f"""
            const {{ createLocalApp }} = require('./scripts/local-server.js');
            const app = createLocalApp({{ seedDemo: true, nonMemberIds: ['555'] }});
            app.server.listen({port}, '127.0.0.1', () => console.log('READY'));
        """],
        cwd=str(ROOT), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )

    errors = []
    try:
        wait_for_server(f"{page_base}/index.html")
        init_riya = signed_init_data(102, "Riya")
        init_priya = signed_init_data(103, "Priya", start_param="gn100999")
        init_outsider = signed_init_data(555, "Outsider")

        is_state_get = lambda url: url.startswith(api) and "action=state" in url  # noqa: E731
        is_post = lambda url: url.startswith(api) and "api=1" in url  # noqa: E731

        with sync_playwright() as p:
            browser = p.chromium.launch()

            def new_context(tg_cfg=None, viewport=MOBILE, motion="reduce", sw=False):
                # Service workers stay off except in the offline tests: requests they answer
                # skip page.route, which the other tests rely on.
                ctx = browser.new_context(viewport=viewport, permissions=["clipboard-read", "clipboard-write"], reduced_motion=motion,
                                          service_workers="allow" if sw else "block")
                ctx.add_init_script(f"window.__TG_CFG = {json.dumps(tg_cfg or {})};")
                # Telegram's launch data, as Telegram leaves it for the app (and its script) to read.
                ctx.add_init_script("""(() => { const c = window.__TG_CFG || {}; if (!c.initData) return;
                  try { sessionStorage.setItem('__telegram__initParams', JSON.stringify({ tgWebAppData: c.initData,
                    tgWebAppVersion: c.version || '8.0', tgWebAppPlatform: c.platform || 'unknown',
                    tgWebAppThemeParams: c.theme ? JSON.stringify(c.theme) : undefined })); } catch (e) {} })();""")
                ctx.route("https://telegram.org/js/telegram-web-app.js",
                          lambda route: route.fulfill(status=200, content_type="application/javascript", body=TG_STUB))
                return ctx

            def track(page, label, expect_fail=False):
                def on_console(msg):
                    if msg.type != "error":
                        return
                    if expect_fail and ("Failed to load resource" in msg.text or "net::ERR" in msg.text):
                        return
                    errors.append(f"{label} console.error: {msg.text}")

                page.on("pageerror", lambda err: errors.append(f"{label} pageerror: {err}"))
                page.on("console", on_console)
                if not expect_fail:
                    page.on("requestfailed", lambda req: errors.append(f"{label} requestfailed: {req.url} {req.failure}"))
                return page

            def api_state(page, gid=GID):
                return page.evaluate(
                    "([api, gid]) => fetch(api + '?' + new URLSearchParams({ action: 'state', group: gid, initData: window.__TG_CFG.initData })).then((r) => r.json())",
                    [api, gid],
                )

            def api_post(page, body, gid=GID):
                return page.evaluate(
                    """([api, gid, body]) => fetch(api + '?api=1', { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                         body: JSON.stringify(Object.assign({ group: gid, initData: window.__TG_CFG.initData }, body)) }).then((r) => r.json())""",
                    [api, gid, body],
                )

            def hold(page, matcher):
                held = []
                page.route(matcher, lambda route: held.append(route))
                return held

            def release(page, matcher, held, abort=False):
                """Let every held request through (or fail it), then stop holding. Answer first:
                unrouting a handler that is still holding a request lets that request through."""
                for route in held:
                    route.abort() if abort else route.continue_()
                page.unroute(matcher)

            # ---------------- 1. Static pages ----------------
            ctx = new_context(viewport={"width": 1100, "height": 820})
            page = track(ctx.new_page(), "static")
            page.goto(f"{page_base}/index.html")
            assert "Split group expenses right inside Telegram" in text(page, "h1")
            page.goto(f"{page_base}/setup.html")
            assert "@BotFather" in text(page, "main")
            assert page.get_attribute("#make-copy", "href").endswith("/copy")
            assert page.locator("[data-copy-code]").count() == 2
            page.set_viewport_size(MOBILE)
            for path in ("index.html", "setup.html"):
                page.goto(f"{page_base}/{path}")
                assert_no_overflow(page, path)
            ctx.close()

            # ---------------- 2. Pay page ----------------
            ctx = new_context()
            page = track(ctx.new_page(), "pay")
            page.goto(f"{page_base}/pay.html?to=Rahul&from=Amit&pa=rahul%40okicici&am=1050&tn=Goa%20trip")
            assert text(page, "#pay-title") == "Pay ₹1,050 to Rahul"
            upi = "pa=rahul@okicici&pn=Rahul&am=1050&cu=INR&tn=Goa%20trip"
            assert page.get_attribute("#btn-upi", "href") == "upi://pay?" + upi, page.get_attribute("#btn-upi", "href")
            assert page.get_attribute("#btn-gpay", "href") == "tez://upi/pay?" + upi
            assert page.get_attribute("#btn-phonepe", "href") == "phonepe://pay?" + upi
            assert page.get_attribute("#btn-paytm", "href") == "paytmmp://pay?" + upi
            assert "wa.me" in page.get_attribute("#wa-share", "href")
            page.click('button[commandfor="upi-val"]')
            page.wait_for_function("document.querySelector('button[commandfor=\"upi-val\"] + .tip').textContent.includes('Copied')")
            assert page.evaluate("navigator.clipboard.readText()") == "rahul@okicici"
            assert_no_overflow(page, "pay")
            page.screenshot(path=str(SHOTS / "pay-light.png"), full_page=True)
            page.emulate_media(color_scheme="dark")
            page.reload()
            assert page.get_attribute("html", "data-scheme") == "dark"
            assert contrast(page, "#pay-title") >= 4.5
            assert contrast(page, "#btn-gpay") >= 4.5, "primary pay button text in dark mode"
            page.screenshot(path=str(SHOTS / "pay-dark.png"), full_page=True)
            page.emulate_media(color_scheme="light")

            # Missing UPI ID: app buttons are disabled until a valid VPA is typed.
            page.goto(f"{page_base}/pay.html?to=Priya&from=Amit&am=650.5&tn=Goa")
            assert text(page, "#pay-title") == "Pay ₹650.5 to Priya"
            assert page.get_attribute("#btn-upi", "href") is None
            assert page.get_attribute("#btn-upi", "aria-disabled") == "true"
            assert page.is_visible("#manual-upi")
            page.fill("#manual-upi", "priya@oksbi")
            assert page.get_attribute("#btn-upi", "href") == "upi://pay?pa=priya@oksbi&pn=Priya&am=650.50&cu=INR&tn=Goa"
            assert "pa%3Dpriya%2540oksbi" in page.get_attribute("#wa-share", "href")

            # Broken amount: no payable links.
            page.goto(f"{page_base}/pay.html?to=Rahul&pa=rahul@okicici&am=abc")
            assert page.is_visible("#pay-error")
            assert page.get_attribute("#btn-upi", "href") is None

            # Opened with Telegram initData in the hash: the token must not leak into the share link.
            page.goto(f"{page_base}/pay.html?to=Rahul&pa=rahul@okicici&am=1050&tn=Goa#tgWebAppData={urllib.parse.quote(init_riya)}&tgWebAppVersion=8.0")
            wa = page.get_attribute("#wa-share", "href")
            assert "tgWebAppData" not in urllib.parse.unquote(wa) and "hash" not in urllib.parse.unquote(wa), wa
            assert page.get_attribute("#btn-upi", "href").startswith("upi://pay?pa=rahul@okicici&")
            ctx.close()

            # ---------------- 3. Screens (Riya inside Telegram, read-only). The app is always light,
            # whatever Telegram's theme, so older eyes get the same clear screen. ----------------
            app_url = f"{page_base}/app.html?api={urllib.parse.quote(api, safe=':/')}&group={GID}"
            for scheme, theme in (("light", LIGHT_THEME), ("dark", DARK_THEME)):
                ctx = new_context({"initData": init_riya, "dark": scheme == "dark", "theme": theme})
                page = track(ctx.new_page(), f"screens-{scheme}")
                page.goto(app_url)
                wait_text(page, "#summary", "Overall, you are owed₹6,800")
                assert_no_overflow(page, f"home {scheme}")
                page.screenshot(path=str(SHOTS / f"home-{scheme}.png"))
                assert contrast(page, ".sum-head") >= 4.5, "summary text contrast"
                assert contrast(page, "#chip-settle") >= 4.5, "Settle up button contrast"
                assert contrast(page, "#fab-add") >= 4.5, "Add expense button contrast"
                assert contrast(page, ".p-row .p-what") >= 4.5, "people list text contrast"

                page.click("#fab-add")
                wait_open(page, "#sheet-expense")
                page.fill("#exp-desc", "Dinner at Brittos")
                page.fill("#exp-amount", "2400")
                page.screenshot(path=str(SHOTS / f"add-expense-{scheme}.png"))
                tg_back(page)
                wait_closed(page, "#sheet-expense")

                page.click("#chip-settle")
                wait_open(page, "#sheet-settle")
                page.screenshot(path=str(SHOTS / f"settle-up-{scheme}.png"))
                tg_back(page)

                more(page, "#chip-balances")
                wait_open(page, "#sheet-balances")
                page.locator(".bal-row").nth(1).click()
                page.screenshot(path=str(SHOTS / f"balances-{scheme}.png"))
                tg_back(page)

                more(page, "#chip-totals")
                wait_open(page, "#sheet-totals")
                wait_text(page, "#total-spent", "₹16,000")
                page.screenshot(path=str(SHOTS / f"totals-{scheme}.png"))
                tg_back(page)

                page.click("#settings-btn")
                wait_open(page, "#sheet-settings")
                page.screenshot(path=str(SHOTS / f"settings-{scheme}.png"))
                tg_back(page)
                wait_closed(page, "#sheet-settings")
                assert tg(page)["back"] is False
                ctx.close()

                ctx = new_context({"initData": init_riya, "dark": scheme == "dark", "theme": theme})
                page = track(ctx.new_page(), f"no-group-{scheme}")
                page.goto(f"{page_base}/app.html?api={api}")
                wait_text(page, "#gate-title", "Open SplitBot from your group")
                assert "📊 Open" in text(page, "#gate-text")
                page.screenshot(path=str(SHOTS / f"open-from-group-{scheme}.png"))
                if scheme == "light":
                    page.screenshot(path=str(STATES / "no-group.png"))
                ctx.close()

            # ---------------- 4. Priya: opened via startapp, owes money, deep links ----------------
            ctx = new_context({"initData": init_priya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "priya")
            page.goto(f"{page_base}/app.html?api={api}")  # group comes from start_param gn100999
            wait_text(page, "#summary", "Overall, you owe₹3,600")
            row = " ".join(text(page, "#people-row").split())
            assert "Riya" in row and "you owe them ₹3,600" in row, row
            page.click("#chip-settle")
            wait_open(page, "#sheet-settle")
            card = page.locator(".settle-card", has_text="Riya")
            href = card.locator(".pay-link").get_attribute("href")
            assert href == f"{page_base}/pay.html?to=Riya&from=Priya&pa=riya%40okaxis&am=3600&tn=Goa%20%F0%9F%8C%B4", href
            assert "Pay ₹3,600 with UPI" in card.locator(".pay-link").text_content()
            card.locator(".pay-link").click()
            opened = tg(page)["opened"]
            assert len(opened) == 1 and opened[0] == href, opened
            assert page.url.startswith(f"{page_base}/app.html"), "Mini App must not navigate away"
            assert card.locator("[data-receive]").count() == 0, "payer must not be able to mark their own debt received"
            assert "Riya marks it as received" in card.text_content()
            card.locator("[data-why]").click()
            wait_open(page, "#sheet-why")
            assert "Only Riya can mark this as received" in text(page, "#why-record-box")
            assert not page.is_visible("#why-record")
            page.screenshot(path=str(STATES / "own-payment-explained.png"))
            # BackButton closes the sheet first, then the screen under it.
            tg_back(page)
            wait_closed(page, "#sheet-why")
            assert is_open(page, "#sheet-settle")
            tg_back(page)
            wait_closed(page, "#sheet-settle")

            st = api_state(page)
            dinner_id = next(e["event_id"] for e in st["expenses"] if e["desc"] == "Dinner")
            bill_id = st["bills"][0]["bill_id"]
            ctx.close()

            # startapp payload with an edit route: gn<digits>_e_<id>
            ctx = new_context({"initData": signed_init_data(103, "Priya", start_param=f"gn100999_e_{dinner_id}")})
            page = track(ctx.new_page(), "deeplink-edit")
            page.goto(f"{page_base}/app.html?api={api}")
            wait_open(page, "#sheet-expense")
            assert page.input_value("#exp-desc") == "Dinner"
            assert page.input_value("#exp-amount") == "2400"
            assert text(page, "#exp-title") == "Edit expense"
            ctx.close()

            # A Sheet still on older code: Group settings says which version it has, asked from the
            # Sheet itself (not the group copy saved on the phone). A current Sheet shows nothing.
            ctx = new_context({"initData": signed_init_data(102, "Riya", start_param="gn100999")})
            page = track(ctx.new_page(), "sheet-behind")
            page.route("**/*ping=1*", lambda route: route.fulfill(status=200, content_type="application/json", body='{"ok":true,"version":"4.12.0-abc1234"}'))
            page.goto(f"{page_base}/app.html?api={api}")
            page.wait_for_load_state("networkidle")
            page.click("#settings-btn")
            wait_open(page, "#sheet-settings")
            wait_text(page, "#code-update-text", "Your Sheet has SplitBot 4.12.0")
            ctx.close()
            ctx = new_context({"initData": signed_init_data(102, "Riya", start_param="gn100999")})
            page = track(ctx.new_page(), "sheet-current")
            page.goto(f"{page_base}/app.html?api={api}")
            page.wait_for_load_state("networkidle")
            with page.expect_response(lambda r: "ping=1" in r.url):
                page.click("#settings-btn")
            wait_open(page, "#sheet-settings")
            page.wait_for_timeout(500)
            assert page.is_hidden("#code-update"), "the Sheet runs this version: no update note"
            ctx.close()

            # Start param from the URL hash (report) and query (bill), no start_param in initData.
            ctx = new_context({"initData": init_riya})
            page = track(ctx.new_page(), "deeplink-hash")
            page.goto(f"{page_base}/app.html?api={api}#tgWebAppStartParam=gn100999_r&tgWebAppVersion=8.0")
            wait_open(page, "#sheet-totals")
            page.goto(f"{page_base}/app.html?api={api}&tgWebAppStartParam=gn100999_b_{bill_id}")
            wait_open(page, "#sheet-bill")
            wait_text(page, "#bill-title", "Fisherman's Wharf")
            # Deep link to an expense that no longer exists: explain, stay on home.
            page.goto(f"{page_base}/app.html?api={api}&group={GID}#edit=gone123")
            wait_text(page, "#toast", "That expense was deleted or no longer exists.")
            assert not is_open(page, "#sheet-expense")
            page.screenshot(path=str(STATES / "deeplink-missing.png"))
            ctx.close()

            # A raw start_param that is not our payload must never be used as a group id.
            ctx = new_context({"initData": signed_init_data(102, "Riya", start_param="hello")})
            page = track(ctx.new_page(), "deeplink-junk")
            page.goto(f"{page_base}/app.html?api={api}")
            wait_text(page, "#gate-title", "Open SplitBot from your group")
            ctx.close()

            # ---------------- 5. Riya: every change, optimistic with rollback ----------------
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "riya")
            post_types = []
            page.on("request", lambda r: post_types.append(r.headers.get("content-type", "")) if r.method == "POST" else None)
            page.goto(app_url)
            wait_text(page, "#summary", "Overall, you are owed₹6,800")
            rows = [" ".join(c.text_content().split()) for c in page.locator("#people-row .p-row:not(.p-all)").all()]
            for who, amt in (("Priya", "₹3,600"), ("Rahul", "₹1,800"), ("Amit", "₹1,400")):
                assert any(who in r and f"owes you {amt}" in r for r in rows), rows
            assert text(page, "#group-title") == "Goa 🌴"
            assert "4 people" in text(page, "#member-count")
            assert page.locator(".feed-row").count() == 5
            amit_paid = feed_row(page, "Amit paid you").text_content()
            assert "you received" in amit_paid and "₹1,000" in amit_paid, amit_paid
            villa = feed_row(page, "Villa deposit").text_content()
            assert "you lent" in villa and "₹9,000" in villa, villa
            assert "you borrowed" in feed_row(page, "Dinner").text_content()

            # Telegram switching to dark keeps the app light.
            page.evaluate("Telegram.WebApp.colorScheme = 'dark'; window.__tgEmit('themeChanged')")
            assert page.evaluate("getComputedStyle(document.body).backgroundColor") == "rgb(255, 255, 255)"
            page.evaluate("Telegram.WebApp.colorScheme = 'light'; window.__tgEmit('themeChanged')")

            # Settle up: mark Amit's ₹1,400 as received (a double tap records it once).
            page.click("#chip-settle")
            wait_open(page, "#sheet-settle")
            assert tg(page)["back"] is True
            assert page.locator("#settle-list [data-receive]").count() == 3
            page.locator(".settle-card", has_text="Amit").locator("[data-receive]").dblclick()
            page.wait_for_function("document.querySelectorAll('#settle-list [data-receive]').length === 2")
            wait_text(page, "#live-status", "Marked ₹1,400 from Amit as received")
            page.wait_for_load_state("networkidle")
            st = api_state(page)
            assert len(st["payments"]) == 2, "double tap recorded the payment twice"
            assert "notify:success" in tg(page)["haptics"]
            wait_text(page, "#summary", "Overall, you are owed₹5,400")
            page.locator("#settle-list [data-why]").first.click()
            wait_open(page, "#sheet-why")
            assert "Why " in text(page, "#why-body")
            tg_back(page)
            wait_closed(page, "#sheet-why")
            tg_back(page)
            wait_closed(page, "#sheet-settle")

            # Balances: expand a person, turn simplify off and on again.
            more(page, "#chip-balances")
            wait_open(page, "#sheet-balances")
            assert page.locator(".bal-row").count() == 4
            first = page.locator(".bal-row").first
            first.click()
            assert first.get_attribute("aria-expanded") == "true"
            page.click("#simplify-switch")
            wait_text(page, "#live-status", "Simplify debts off")
            page.wait_for_load_state("networkidle")
            assert api_state(page)["settings"]["simplify"] is False
            assert first.get_attribute("aria-expanded") == "true", "expanded rows survive a re-render"
            page.click("#simplify-switch")
            wait_text(page, "#live-status", "Simplify debts on")
            page.wait_for_load_state("networkidle")
            tg_back(page)

            # Totals: summary card downloads as PNG.
            more(page, "#chip-totals")
            wait_open(page, "#sheet-totals")
            wait_text(page, "#total-spent", "₹16,000")
            assert "of ₹40,000" in text(page, "#budget-summary")
            assert page.locator("#trip-card-svg").count() == 1
            with page.expect_download() as dl:
                page.click("#download-card-btn")
            assert dl.value.suggested_filename == "trip-summary.png"
            assert Path(dl.value.path()).read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"
            tg_back(page)

            # Add an expense, split without Amit, through MainButton.
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            assert tg(page)["main"] == {"text": "Save", "visible": True}
            page.fill("#exp-desc", "Scooter rental")
            assert "cat-travel" in page.get_attribute("#exp-cat-btn", "class"), "category guessed from the description"
            page.fill("#exp-amount", "800")
            assert "₹200/person" in text(page, "#exp-split-summary")
            page.click("#exp-split-btn")
            wait_open(page, "#sheet-split")
            assert tg(page)["main"]["text"] == "Done"
            page.uncheck('[data-inc="104"]')
            wait_text(page, "#split-footer", "₹266.67/person")
            tg_main(page)
            wait_closed(page, "#sheet-split")
            assert "Rahul and Priya" in text(page, "#exp-with")
            assert tg(page)["main"]["text"] == "Save"
            tg_main(page)
            assert not is_open(page, "#sheet-expense"), "editor closes at once (optimistic)"
            assert feed_row(page, "Scooter rental").count() == 1
            wait_row_saved(page, "Scooter rental")
            scooter = next(e for e in api_state(page)["expenses"] if e["desc"] == "Scooter rental")
            assert sorted(scooter["shares"].keys()) == ["101", "102", "103"] and scooter["amount_paise"] == 80000, scooter
            assert tg(page)["main"]["visible"] is False

            # Validation: nothing reaches the server until the form makes sense.
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            tg_main(page)
            wait_text(page, "#exp-form-error", "Add a description")
            page.fill("#exp-desc", "Test")
            tg_main(page)
            wait_text(page, "#exp-form-error", "Enter an amount")
            page.fill("#exp-amount", "abc")
            tg_main(page)
            wait_text(page, "#exp-form-error", "Amounts can only use numbers")
            page.fill("#exp-amount", "0")
            tg_main(page)
            wait_text(page, "#exp-form-error", "more than zero")
            page.fill("#exp-amount", "100.555")
            tg_main(page)
            wait_text(page, "#exp-form-error", "at most 2 decimal places")
            assert page.get_attribute("#exp-amount", "aria-invalid") == "true"
            page.screenshot(path=str(STATES / "validation-amount.png"))
            page.fill("#exp-amount", "100")
            page.click("#exp-split-btn")
            wait_open(page, "#sheet-split")
            page.click("#split-tab-exact")
            assert page.input_value('[data-val="101"]') == "25"
            page.fill('[data-val="101"]', "40")
            wait_text(page, "#split-status", "₹15 too much")
            tg_main(page)
            wait_text(page, "#split-status", "The amounts add up to ₹115, not ₹100")
            assert is_open(page, "#sheet-split")
            page.screenshot(path=str(STATES / "validation-split.png"))
            page.click("#split-tab-equal")
            page.click("#split-all")  # None
            tg_main(page)
            wait_text(page, "#split-status", "Pick at least one person")
            page.click("#split-all")  # All
            tg_main(page)
            wait_closed(page, "#sheet-split")
            tg_back(page)
            wait_closed(page, "#sheet-expense")
            assert feed_row(page, "Test").count() == 0

            # Edit: the editor shows the real split (Dinner excluded Amit).
            feed_row(page, "Dinner").click()
            wait_open(page, "#sheet-detail")
            assert "₹2,400" in text(page, "#detail-amount")
            assert "Rahul" in text(page, "#detail-body")
            page.click("#detail-edit")
            wait_open(page, "#sheet-expense")
            assert text(page, "#exp-title") == "Edit expense"
            assert page.input_value("#exp-desc") == "Dinner"
            assert page.input_value("#exp-amount") == "2400"
            assert text(page, "#exp-payer-btn") == "Rahul"
            assert tg(page)["main"]["text"] == "Save changes"
            page.click("#exp-split-btn")
            wait_open(page, "#sheet-split")
            assert not page.is_checked('[data-inc="104"]') and page.is_checked('[data-inc="103"]')
            tg_main(page)
            wait_closed(page, "#sheet-split")
            page.fill("#exp-amount", "3000")
            tg_main(page)
            wait_text(page, "#detail-amount", "₹3,000")
            page.wait_for_load_state("networkidle")
            dinner = next(e for e in api_state(page)["expenses"] if e["desc"] == "Dinner")
            assert dinner["amount_paise"] == 300000 and "104" not in dinner["shares"], dinner
            tg_back(page)
            wait_closed(page, "#sheet-detail")

            # Delete with confirmation; success toast.
            feed_row(page, "Scooter rental").click()
            wait_open(page, "#sheet-detail")
            page.click("#detail-delete")
            assert page.is_visible("#detail-confirm")
            page.click("#detail-delete-confirm")
            wait_closed(page, "#sheet-detail")
            assert feed_row(page, "Scooter rental").count() == 0, "row disappears at once"
            wait_text(page, "#toast", "Deleted “Scooter rental”")
            page.screenshot(path=str(STATES / "success-toast.png"))
            page.wait_for_load_state("networkidle")
            assert not any(e["desc"] == "Scooter rental" for e in api_state(page)["expenses"])

            # Activity keeps the delete on record, with who did it.
            more(page, "#chip-activity")
            wait_open(page, "#sheet-activity")
            act = page.text_content("#activity-list")
            assert "You deleted “Scooter rental”" in act, act[:400]
            assert "You edited “Dinner" in act, act[:400]
            assert page.locator("#activity-list .act-row.del").count() >= 1
            page.screenshot(path=str(STATES / "activity.png"))
            tg_back(page)
            wait_closed(page, "#sheet-activity")

            # Optimistic add the server refuses: rolled back, the form comes back with the reason.
            held = hold(page, is_post)
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-desc", "Parasailing")
            page.fill("#exp-amount", "3000")
            tg_main(page)
            poll(page, lambda: len(held) > 0)
            row = feed_row(page, "Parasailing")
            assert "Saving:" in row.text_content()
            assert row.get_attribute("aria-disabled") is None, "a row being saved can already be opened"
            page.screenshot(path=str(STATES / "saving-pending.png"))
            answer = {"Access-Control-Allow-Origin": "*", "Content-Type": "application/json"}
            held[0].fulfill(status=200, headers=answer,
                            body=json.dumps({"ok": False, "error": "Shares must add up to the amount", "_status": 400}))
            page.unroute(is_post)
            wait_open(page, "#sheet-expense")
            wait_text(page, "#exp-form-error", "Shares must add up")
            assert feed_row(page, "Parasailing").count() == 0, "refused add must roll back"
            assert page.input_value("#exp-desc") == "Parasailing" and page.input_value("#exp-amount") == "3000"
            assert "notify:error" in tg(page)["haptics"]
            page.screenshot(path=str(STATES / "save-failed-rolled-back.png"))
            # Try again; this time the server is busy (503): the change waits on the phone, then goes.
            held = hold(page, is_post)
            tg_main(page)
            poll(page, lambda: len(held) > 0)
            held[0].fulfill(status=200, headers=answer,
                            body=json.dumps({"ok": False, "error": "The sheet is busy. Try again in a moment.", "_status": 503}))
            page.unroute(is_post)
            wait_text(page, "#toast", "Saved on this phone")
            wait_text(page, "#bill-banners", "1 change on this phone, not sent yet")
            assert "Not sent yet" in feed_row(page, "Parasailing").text_content()
            assert not is_open(page, "#sheet-expense")
            page.screenshot(path=str(STATES / "kept-after-hiccup.png"))
            page.click("[data-sync-now]")
            wait_row_saved(page, "Parasailing")
            assert len([e for e in api_state(page)["expenses"] if e["desc"] == "Parasailing"]) == 1

            # Foreign currency keeps the original amount visible.
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-desc", "Thai massage")
            page.select_option("#exp-currency", "THB")
            page.fill("#exp-amount", "1000")
            tg_main(page)
            wait_row_saved(page, "Thai massage")
            thai = feed_row(page, "Thai massage")
            sub = thai.locator(".row-sub").text_content()
            assert "THB" in sub and "1,000" in sub, sub
            assert "₹" in thai.locator(".effect").text_content(), "your share shows in rupees"
            page.screenshot(path=str(STATES / "foreign-currency.png"))
            thai.click()
            wait_open(page, "#sheet-detail")
            assert "THB" in text(page, "#detail-amount") and "≈ ₹" in text(page, "#detail-meta")
            page.screenshot(path=str(STATES / "foreign-currency-detail.png"))
            tg_back(page)
            wait_closed(page, "#sheet-detail")

            # Someone else deleted the expense while it was open: explain and refresh.
            cab_id = next(e["event_id"] for e in api_state(page)["expenses"] if e["desc"] == "Cab from airport")
            feed_row(page, "Cab from airport").click()
            wait_open(page, "#sheet-detail")
            assert api_post(page, {"action": "undo", "event_id": cab_id})["ok"] is True
            page.click("#detail-edit")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-amount", "700")
            tg_main(page)
            wait_text(page, "#toast", "Someone changed this group")
            wait_row_gone(page, "Cab from airport")
            wait_closed(page, "#sheet-detail")
            page.screenshot(path=str(STATES / "conflict-refreshed.png"))

            # Bill: claim the unclaimed item for Priya, then save it as an expense.
            page.locator(".bill-banner[data-bill]").click()
            wait_open(page, "#sheet-bill")
            assert "Nobody has tapped Pitcher yet." in text(page, "#bill-unclaimed")
            page.select_option("#bill-claimer", "103")
            page.click('[data-item="i3"]')
            page.wait_for_function("document.querySelector('[data-item=\"i3\"]').getAttribute('aria-pressed') === 'true'")
            assert page.input_value("#bill-claimer") == "103", "claimer selection must survive a re-render"
            page.wait_for_selector("#bill-unclaimed", state="hidden")
            page.wait_for_load_state("networkidle")
            assert "103" in api_state(page)["bills"][0]["items"][2]["claimed_by"]
            page.click("#bill-finalize")
            wait_text(page, "#bill-actions", "Saved to expenses")
            assert api_state(page)["bills"][0].get("finalized_event_id")
            tg_back(page)
            wait_closed(page, "#sheet-bill")

            # Group settings: title, member, trip mode, budget, kitty, member UPI and rules, CSV.
            page.click("#settings-btn")
            wait_open(page, "#sheet-settings")
            page.fill("#title-input", "Goa trip 🌴")
            page.press("#title-input", "Enter")
            wait_text(page, "#group-title", "Goa trip 🌴")
            page.fill("#new-member-name", "Mom")
            page.click('#member-form button[type="submit"]')
            wait_text(page, "#member-list", "Mom")
            page.fill("#new-member-name", "mom")
            page.click('#member-form button[type="submit"]')
            wait_text(page, "#settings-error", "already in this group")
            page.fill("#new-member-name", "")
            page.click("#trip-switch")
            wait_text(page, "#live-status", "Trip mode off")
            page.fill("#budget-input", "50000")
            page.press("#budget-input", "Enter")
            wait_text(page, "#live-status", "Budget set to ₹50,000")
            page.fill("#kitty-amt", "2000")
            page.click('#kitty-form button[type="submit"]')
            wait_text(page, "#settings-kitty", "₹2,000")
            page.locator("#member-list [data-member]", has_text="Mom").click()
            wait_open(page, "#sheet-member")
            page.fill("#upi-input", "not a upi")
            page.press("#upi-input", "Enter")
            wait_text(page, "#member-error", "UPI ID")
            page.fill("#upi-input", "mom@okhdfc")
            page.press("#upi-input", "Enter")
            wait_text(page, "#live-status", "UPI ID saved")
            page.fill("#rule-text", "No Meat")
            page.press("#rule-text", "Enter")
            wait_text(page, "#rules-list", "no meat")
            tg_back(page)
            wait_closed(page, "#sheet-member")
            assert is_open(page, "#sheet-settings")
            wait_text(page, "#member-list", "mom@okhdfc")
            # Someone added by mistake is removed from their page, and is gone from Members.
            count_before = text(page, "#member-count")
            page.fill("#new-member-name", "Random")
            page.click('#member-form button[type="submit"]')
            wait_text(page, "#member-list", "Random")
            page.locator("#member-list [data-member]", has_text="Random").click()
            wait_open(page, "#sheet-member")
            wait_text(page, "#remove-sub", "balance is zero")
            page.click("#remove-btn")
            wait_text(page, "#remove-confirm-text", "Remove Random?")
            page.screenshot(path="/tmp/shots-remove.png")
            page.click("#remove-go")
            wait_text(page, "#live-status", "Random removed")
            wait_closed(page, "#sheet-member")
            poll(page, lambda: "Random" not in text(page, "#member-list"))
            # ...and from the people count and the Equally list of a new expense.
            poll(page, lambda: text(page, "#member-count") == count_before)
            tg_back(page)
            wait_closed(page, "#sheet-settings")
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.click("#exp-split-btn")
            wait_open(page, "#sheet-split")
            assert "Random" not in text(page, "#split-list"), text(page, "#split-list")
            tg_main(page)
            wait_closed(page, "#sheet-split")
            tg_back(page)
            wait_closed(page, "#sheet-expense")
            page.click("#settings-btn")
            wait_open(page, "#sheet-settings")
            # Members on Telegram and yourself have no Remove.
            page.locator("#member-list [data-member]").first.click()
            wait_open(page, "#sheet-member")
            assert page.is_hidden("#remove-sec")
            tg_back(page)
            wait_closed(page, "#sheet-member")
            page.fill("#csv-paste", "Date,Description,Category,Cost,Currency,Rahul,Riya\n2026-11-01,Snacks,Food,200,INR,100,-100")
            page.click("#import-csv-btn")
            wait_text(page, "#feed", "Snacks")
            with page.expect_download() as dl:
                page.click("#export-csv-btn")
            csv_text = Path(dl.value.path()).read_text()
            assert csv_text.startswith("Date,Description,Category,Cost,Currency,Rahul"), csv_text[:80]
            assert "Snacks" in csv_text
            assert_no_overflow(page, "settings")
            tg_back(page)
            page.wait_for_load_state("networkidle")
            st = api_state(page)
            assert st["settings"]["title"] == "Goa trip 🌴" and st["settings"]["trip_mode"] is False and st["settings"]["budget_paise"] == 5000000
            mom = next(m for m in st["members"] if m["name"] == "Mom")
            assert mom["upi_id"] == "mom@okhdfc" and mom["rules"] == ["no meat"], mom
            assert post_types and all(t.startswith("text/plain") for t in post_types), post_types

            # Keyboard open: the focused field stays above it.
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.focus("#exp-amount")
            page.set_viewport_size({"width": 390, "height": 400})
            page.evaluate("window.__tgEmit('viewportChanged', { isStateStable: true })")
            page.wait_for_timeout(350)
            box = page.evaluate("(() => { const r = document.querySelector('#exp-amount').getBoundingClientRect(); return [r.top, r.bottom, innerHeight]; })()")
            assert box[0] >= 0 and box[1] <= box[2], box
            page.screenshot(path=str(STATES / "keyboard-open.png"))
            page.set_viewport_size(MOBILE)
            tg_back(page)

            # ---------------- 6. Load states: skeleton, cached-then-fresh, refresh failed, offline ----------------
            page.wait_for_function("Object.keys(localStorage).some((k) => k.startsWith('splitbot_cache_v1:'))")
            assert api_post(page, {"action": "add_expense", "desc": "Fresh juice", "amount": 300, "category": "food"})["ok"] is True
            held = hold(page, is_state_get)
            page.reload()
            wait_text(page, "#group-title", "Goa trip 🌴")  # painted from cache while the server is still busy
            assert page.is_visible("#sync-status")
            assert feed_row(page, "Fresh juice").count() == 0
            first_paint = page.evaluate("(performance.getEntriesByName('splitbot-first-render')[0] || {}).startTime")
            page.screenshot(path=str(STATES / "cached-refreshing.png"))
            poll(page, lambda: len(held) > 0)
            release(page, is_state_get, held)
            wait_text(page, "#feed", "Fresh juice")
            page.wait_for_selector("#sync-status", state="hidden")
            print(f"First render from cache: {first_paint:.0f} ms after navigation start")
            ctx.close()

            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "states", expect_fail=True)
            held = hold(page, is_state_get)
            page.goto(app_url)
            poll(page, lambda: len(held) > 0)
            assert page.get_attribute("#app", "aria-busy") == "true" and page.is_visible(".sk-row")
            page.screenshot(path=str(STATES / "first-load-skeleton.png"))
            release(page, is_state_get, held)
            wait_text(page, "#summary", "Overall")
            page.wait_for_function("Object.keys(localStorage).some((k) => k.startsWith('splitbot_cache_v1:'))")

            page.route(is_state_get, lambda route: route.abort())
            page.reload()
            page.wait_for_selector("#app-error:not([hidden])")
            assert "Couldn't reach SplitBot, showing what you saw at" in text(page, "#app-error-text")
            assert page.is_visible("#app-error-retry") and "Overall" in text(page, "#summary")
            page.screenshot(path=str(STATES / "refresh-failed-cached.png"))
            page.unroute(is_state_get)
            page.click("#app-error-retry")
            page.wait_for_selector("#app-error", state="hidden")

            ctx.set_offline(True)
            page.wait_for_selector("#app-error:not([hidden])")
            wait_text(page, "#app-error-text", "You're offline")
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-desc", "Offline coffee")
            page.fill("#exp-amount", "120")
            tg_main(page)
            # Kept on the phone: the sheet closes, the row says it isn't sent yet, nothing reaches the server.
            wait_closed(page, "#sheet-expense")
            wait_text(page, "#toast", "Saved on this phone")
            wait_text(page, "#bill-banners", "1 change on this phone, not sent yet")
            assert "Not sent yet" in feed_row(page, "Offline coffee").text_content()
            stored = page.evaluate("Object.entries(localStorage).filter(([k]) => k.startsWith('splitbot_outbox_v1:')).map(([, v]) => JSON.parse(v))")
            assert len(stored) == 1 and stored[0][0]["action"] == "add_expense" and stored[0][0]["payload"]["desc"] == "Offline coffee", stored
            page.screenshot(path=str(STATES / "offline-save.png"))
            # Edit it while still offline: the edit queues behind the add.
            feed_row(page, "Offline coffee").click()
            wait_open(page, "#sheet-detail")
            page.click("#detail-edit")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-amount", "150")
            tg_main(page)
            wait_closed(page, "#sheet-expense")
            wait_text(page, "#bill-banners", "2 changes on this phone, not sent yet")
            page.screenshot(path=str(STATES / "offline-cached.png"))
            ctx.set_offline(False)
            page.wait_for_selector("#app-error", state="hidden")
            wait_row_saved(page, "Offline coffee")
            wait_text(page, "#toast", "Your 2 waiting changes were sent")
            assert page.locator("#bill-banners .note-wait").count() == 0
            coffee = [e for e in api_state(page)["expenses"] if e["desc"] == "Offline coffee"]
            assert len(coffee) == 1 and coffee[0]["amount_paise"] == 15000 and coffee[0]["event_id"].startswith("op_"), coffee
            assert page.evaluate("Object.keys(localStorage).filter((k) => k.startsWith('splitbot_outbox_v1:')).length") == 0
            ctx.close()

            # No cache + server unreachable -> full screen with retry.
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "unreachable", expect_fail=True)
            page.route(is_state_get, lambda route: route.abort())
            page.goto(app_url)
            wait_text(page, "#gate-title", "Can't reach SplitBot")
            assert page.is_visible("#gate-retry")
            page.screenshot(path=str(STATES / "unreachable-no-cache.png"))
            page.unroute(is_state_get)
            page.click("#gate-retry")
            wait_text(page, "#summary", "Overall")
            ctx.close()

            # No cache + truly offline -> "You're offline", loads by itself when back online.
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "offline-first", expect_fail=True)
            held = hold(page, is_state_get)
            page.goto(app_url)
            poll(page, lambda: len(held) > 0)
            ctx.set_offline(True)
            release(page, is_state_get, held, abort=True)
            wait_text(page, "#gate-title", "You're offline")
            page.screenshot(path=str(STATES / "offline-first-load.png"))
            ctx.set_offline(False)
            wait_text(page, "#summary", "Overall")
            ctx.close()

            # Apps Script answering with an HTML page (wrong deployment) -> clear explanation + retry.
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "html-error")
            page.route(is_state_get, lambda route: route.fulfill(
                status=200, headers={"Access-Control-Allow-Origin": "*", "Content-Type": "text/html"},
                body="<!doctype html><html><body>Sign in - Google Accounts</body></html>"))
            page.goto(app_url)
            wait_text(page, "#gate-title", "SplitBot couldn't load this group")
            assert "sent a web page instead of data" in text(page, "#gate-text")
            page.screenshot(path=str(STATES / "server-html-error.png"))
            page.unroute(is_state_get)
            page.click("#gate-retry")
            wait_text(page, "#summary", "Overall")
            ctx.close()

            # ---------------- 7. Who-are-you gates ----------------
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "missing-server")
            page.goto(f"{page_base}/app.html?group={GID}")
            wait_text(page, "#gate-text", "This app link is missing its server address.")
            assert "Check Bot Status" in text(page, "#gate-text") and "@BotFather" in text(page, "#gate-text")
            assert not page.is_visible("#mode-badge")
            page.screenshot(path=str(STATES / "missing-server-address.png"))
            ctx.close()

            ctx = new_context()
            page = track(ctx.new_page(), "no-initdata")
            page.goto(app_url)
            wait_text(page, "#gate-title", "Please reopen SplitBot")
            assert "Open SplitBot from Telegram" in text(page, "#gate-hint")
            assert page.is_visible("#gate-retry") and not page.is_visible("#fab-add")
            assert_no_overflow(page, "401")
            page.screenshot(path=str(STATES / "401-login-expired.png"))
            ctx.close()

            ctx = new_context({"initData": init_outsider, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "outsider")
            page.goto(app_url)
            wait_text(page, "#gate-title", "You're not in this group")
            page.screenshot(path=str(STATES / "403-not-member.png"))
            ctx.close()

            # ---------------- 8. Brand-new group: opening it puts you in; long names, huge amounts, settled ----------------
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "empty-group")
            page.goto(f"{page_base}/app.html?api={api}&group={EMPTY_GID}")
            page.wait_for_selector(".feed-empty")
            assert "No expenses yet" in text(page, ".feed-empty")
            assert "No expenses yet" in text(page, "#summary")
            wait_text(page, "#bill-banners", "Only you here so far")
            page.screenshot(path=str(STATES / "empty-group.png"))
            page.click('#bill-banners [data-open="settings"]')
            wait_open(page, "#sheet-settings")
            long_name = "Bartholomew Maximilian Fitzgerald-Montgomery the Third"
            page.fill("#new-member-name", long_name)
            page.click('#member-form button[type="submit"]')
            wait_text(page, "#member-list", "Bartholomew")
            tg_back(page)
            wait_text(page, ".feed-empty", "No expenses yet")
            page.screenshot(path=str(STATES / "one-friend-added.png"))
            page.click(".feed-empty [data-open]")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-desc", "Celebration dinner at the incredibly long-named seaside restaurant and rooftop bar")
            page.fill("#exp-amount", "123456789.50")
            # Bartholomew paid for himself alone, so Riya (watching) is not involved.
            page.click("#exp-payer-btn")
            wait_open(page, "#sheet-payer")
            page.click('#payer-list [data-payer]:has-text("Bartholomew")')
            wait_closed(page, "#sheet-payer")
            page.click("#exp-split-btn")
            wait_open(page, "#sheet-split")
            page.uncheck('[data-inc="102"]')
            tg_main(page)
            wait_closed(page, "#sheet-split")
            tg_main(page)
            wait_row_saved(page, "Celebration dinner")
            huge = feed_row(page, "Celebration dinner")
            assert "₹12,34,56,789.50" in huge.text_content() and "not involved" in huge.text_content(), huge.text_content()
            assert "All settled up" in text(page, "#summary")
            assert_no_overflow(page, "long and huge")
            page.screenshot(path=str(STATES / "long-names-huge-amount.png"))
            page.screenshot(path=str(STATES / "settled-not-involved.png"))
            huge.click()
            wait_open(page, "#sheet-detail")
            assert_no_overflow(page, "detail huge")
            page.screenshot(path=str(STATES / "detail-huge-amount.png"))
            tg_back(page)
            page.click("#chip-settle")
            wait_open(page, "#sheet-settle")
            wait_text(page, "#settle-list", "Everyone is settled up")
            page.screenshot(path=str(STATES / "settle-everyone-settled.png"))
            tg_back(page)
            more(page, "#chip-totals")
            wait_open(page, "#sheet-totals")
            wait_text(page, "#total-spent", "₹12,34,56,789.50")
            assert_no_overflow(page, "totals huge")
            page.screenshot(path=str(STATES / "totals-huge-amount.png"))
            ctx.close()

            # ---------------- 9. Large group: 24 people, 240 expenses ----------------
            big = json.dumps(big_group_state())
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "big-group")
            page.route(is_state_get, lambda route: route.fulfill(
                status=200, headers={"Access-Control-Allow-Origin": "*", "Content-Type": "application/json"}, body=big))
            page.goto(f"{page_base}/app.html?api={api}&group=-100555")
            wait_text(page, "#member-count", "24 people")
            assert page.locator(".feed-row").count() == 80
            assert "+20" in text(page, "#member-stack")
            page.click("#feed-more")
            assert page.locator(".feed-row").count() == 160
            more(page, "#search-btn")
            page.fill("#feed-search", "expense 17 tickets")
            page.wait_for_function("document.querySelectorAll('.feed-row').length === 1")
            page.fill("#feed-search", "nothing-like-this")
            wait_text(page, "#feed", "No matches")
            page.fill("#feed-search", "")
            page.wait_for_function("document.querySelectorAll('.feed-row').length === 80")
            assert_no_overflow(page, "big group")
            page.screenshot(path=str(STATES / "many-members-expenses.png"))
            more(page, "#chip-balances")
            wait_open(page, "#sheet-balances")
            assert page.locator(".bal-row").count() == 24
            page.screenshot(path=str(STATES / "many-members-balances.png"))
            tg_back(page)
            page.click("#chip-settle")
            wait_open(page, "#sheet-settle")
            page.screenshot(path=str(STATES / "many-members-settle.png"))
            ctx.close()

            # ---------------- 10. Static demo (GitHub Pages, no API) ----------------
            ctx = new_context()
            page = track(ctx.new_page(), "app-demo")
            page.goto(f"{page_base}/app.html?demo=1")
            wait_text(page, "#mode-badge", "Demo")
            wait_text(page, "#summary", "Overall, you owe")
            more(page, "#chip-totals")
            wait_open(page, "#sheet-totals")
            wait_text(page, "#total-spent", "₹16,800")
            page.click("#sheet-totals .sheet-back")
            wait_closed(page, "#sheet-totals")
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-desc", "Ice cream")
            page.fill("#exp-amount", "200")
            page.click("#exp-save")
            wait_row_saved(page, "Ice cream")
            feed_row(page, "Ice cream").click()
            wait_open(page, "#sheet-detail")
            page.click("#detail-delete")
            page.click("#detail-delete-confirm")
            wait_row_gone(page, "Ice cream")
            page.click("#settings-btn")
            wait_open(page, "#sheet-settings")
            assert "Demo mode" in text(page, "#settings-about")
            page.keyboard.press("Escape")
            wait_closed(page, "#sheet-settings")
            # The demo has two groups: the Groups screen totals them and switches between them.
            page.click("#groups-btn")
            wait_open(page, "#sheet-groups")
            assert "Overall, you are owed" in text(page, "#groups-total") and "across 2 groups" in text(page, "#groups-total")
            assert page.locator("#groups-list .g-row").count() == 2
            assert_no_overflow(page, "groups")
            page.screenshot(path=str(STATES / "groups-demo.png"))
            page.click('#groups-list .g-row:has-text("Flat 4B")')
            wait_text(page, "#group-title", "Flat 4B")
            wait_text(page, "#summary", "Overall, you are owed")
            assert "group=flat_demo" in page.url, page.url
            page.click("#groups-btn")
            wait_open(page, "#sheet-groups")
            page.click('#groups-list .g-row:has-text("Flat 4B")')  # the group already open: just closes the list
            wait_closed(page, "#sheet-groups")
            page.click("#groups-btn")
            page.click('#groups-list .g-row:has-text("Goa")')
            wait_text(page, "#group-title", "Goa")
            ctx.close()

            # Plain browser with no parameters at all is the demo too.
            ctx = new_context()
            page = track(ctx.new_page(), "app-plain")
            page.goto(f"{page_base}/app.html")
            wait_text(page, "#mode-badge", "Demo")
            ctx.close()

            # ---------------- 11. Motion on: drag a sheet down to dismiss, screens spring back ----------------
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME}, motion="no-preference")
            page = track(ctx.new_page(), "motion")
            page.goto(app_url)
            wait_text(page, "#summary", "Overall")
            page.click("#chip-settle")
            wait_open(page, "#sheet-settle")
            page.wait_for_timeout(700)
            page.locator("#settle-list [data-why]").first.click()
            wait_open(page, "#sheet-why")
            page.wait_for_timeout(700)

            def drag(dy, steps, pause):
                b = page.locator("#sheet-why .grab").bounding_box()
                x, y = b["x"] + b["width"] / 2, b["y"] + 10
                page.mouse.move(x, y)
                page.mouse.down()
                for i in range(1, steps + 1):
                    page.mouse.move(x, y + dy * i / steps)
                    page.wait_for_timeout(pause)
                page.mouse.up()

            drag(40, 8, 40)  # small, slow: springs back
            page.wait_for_timeout(700)
            assert is_open(page, "#sheet-why"), "a short slow drag must not dismiss"
            assert page.evaluate("getComputedStyle(document.querySelector('#sheet-why .panel')).transform") in ("none", "matrix(1, 0, 0, 1, 0, 0)")
            drag(260, 6, 12)  # quick flick down: dismisses
            wait_closed(page, "#sheet-why")
            assert is_open(page, "#sheet-settle"), "only the sheet closes"
            tg_back(page)
            wait_closed(page, "#sheet-settle")
            ctx.close()

            # ---------------- 12. Offline app: opens with no internet, sends what waited ----------------
            def shell_cached(page):
                return page.evaluate("caches.keys().then((k) => k.some((n) => n.startsWith('splitbot-shell-')))") and \
                    page.evaluate("Boolean(navigator.serviceWorker.controller)")

            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME, "platform": "ios"}, sw=True)
            page = track(ctx.new_page(), "offline-app", expect_fail=True)
            page.goto(app_url)
            wait_text(page, "#summary", "Overall")
            poll(page, lambda: shell_cached(page), timeout=15)
            ctx.set_offline(True)
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-desc", "Ferry tickets")
            page.fill("#exp-amount", "450")
            tg_main(page)
            wait_closed(page, "#sheet-expense")
            wait_text(page, "#bill-banners", "1 change on this phone, not sent yet")
            # Closed and opened again with no internet: the page comes from the phone, the expense is still there.
            page.reload()
            wait_text(page, "#group-title", "Goa")
            wait_text(page, "#app-error-text", "You're offline")
            assert "Not sent yet" in feed_row(page, "Ferry tickets").text_content()
            assert not any(e["desc"] == "Ferry tickets" for e in json.loads(urllib.request.urlopen(
                api + "?" + urllib.parse.urlencode({"action": "state", "group": GID, "initData": init_riya})).read())["expenses"])
            page.screenshot(path=str(STATES / "offline-reopened.png"))
            ctx.set_offline(False)
            wait_row_saved(page, "Ferry tickets")
            ferry = [e for e in api_state(page)["expenses"] if e["desc"] == "Ferry tickets"]
            assert len(ferry) == 1, ferry
            # The same change sent again (a lost answer, or the background sender) is saved once.
            again = api_post(page, {"action": "add_expense", "desc": "Ferry tickets", "amount": 450, "op_id": ferry[0]["event_id"][3:]})
            assert again["ok"] is True and again.get("duplicate") is True, again
            assert len([e for e in api_state(page)["expenses"] if e["desc"] == "Ferry tickets"]) == 1

            # Home-screen tip (phone, inside Telegram): the link it opens carries this person's key.
            wait_text(page, "#bill-banners", "Add SplitBot to your home screen")
            page.click("[data-install]")
            wait_open(page, "#sheet-install")
            assert "Open in Safari" in text(page, "#install-steps")
            page.screenshot(path=str(STATES / "install-sheet-telegram.png"))
            page.click("#install-go")
            home = tg(page)["opened"][-1]
            assert "k=102." in home and home.endswith("#install") and f"group={GID}" in home, home
            tg_back(page)
            wait_closed(page, "#sheet-install")
            page.click("[data-install-hide]")
            wait_text(page, "#toast", "from Settings")
            assert page.locator("[data-install]").count() == 0
            ctx.close()

            # The home-screen app: no Telegram at all, signed in by the key in its link.
            ctx = new_context()
            page = track(ctx.new_page(), "home-screen")
            page.goto(home)
            wait_open(page, "#sheet-install")
            assert "#install" not in page.url and "k=102." in page.url, page.url
            page.keyboard.press("Escape")
            wait_closed(page, "#sheet-install")
            wait_text(page, "#summary", "Overall")
            assert feed_row(page, "Ferry tickets").count() == 1
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-desc", "Bus to Panjim")
            page.fill("#exp-amount", "90")
            page.click("#exp-save")
            wait_row_saved(page, "Bus to Panjim")
            st = json.loads(urllib.request.urlopen(api + "?" + urllib.parse.urlencode({"action": "state", "group": GID, "initData": init_riya})).read())
            bus = [e for e in st["expenses"] if e["desc"] == "Bus to Panjim"]
            assert len(bus) == 1 and bus[0]["actor_id"] == "102", bus
            page.screenshot(path=str(STATES / "home-screen-app.png"))
            ctx.close()

            # ---------------- 13. One app for every group: Groups screen, switching, offline ----------------
            FLAT_GID = "-100888"
            has_copy = "Object.keys(localStorage).some((k) => k.startsWith('splitbot_cache_v1:') && k.includes('|%s|'))"
            flat_state = lambda: json.loads(urllib.request.urlopen(  # noqa: E731
                api + "?" + urllib.parse.urlencode({"action": "state", "group": FLAT_GID, "initData": init_riya})).read())

            # A second group: opening it puts Riya in; one expense gives it some activity.
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "groups-telegram")
            page.goto(f"{page_base}/app.html?api={api}&group={FLAT_GID}")
            page.wait_for_selector(".feed-empty")
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-desc", "Wifi")
            page.fill("#exp-amount", "1200")
            tg_main(page)
            wait_row_saved(page, "Wifi")
            # From Telegram the app opens in the group it was opened from, with a way to the others.
            page.goto(f"{page_base}/app.html?api={api}#tgWebAppStartParam=gn100999_r&tgWebAppVersion=8.0")
            wait_open(page, "#sheet-totals")
            tg_back(page)
            wait_closed(page, "#sheet-totals")
            assert not page.is_visible("#sheet-groups")
            page.wait_for_selector("#groups-btn:visible")
            # The other groups are copied to the phone in the background, so they open at once.
            poll(page, lambda: page.evaluate(has_copy % FLAT_GID), timeout=15)
            page.click("#groups-btn")
            wait_open(page, "#sheet-groups")
            wait_text(page, "#groups-total", "Overall")
            goa_row = page.locator('#groups-list .g-row:has-text("Goa")')
            assert "5 people" in goa_row.text_content() and "you are owed" in goa_row.text_content(), goa_row.text_content()
            assert page.locator("#groups-list .g-row").count() >= 2
            flat_row = page.locator(f'#groups-list .g-row[data-group="{FLAT_GID}"]')
            assert "1 person" in flat_row.text_content() and "settled up" in flat_row.text_content(), flat_row.text_content()
            assert_no_overflow(page, "groups (telegram)")
            page.screenshot(path=str(STATES / "groups.png"))
            tg_back(page)
            wait_closed(page, "#sheet-groups")
            page.click("#groups-btn")
            # Nobody changed that group since its copy was saved: the server only says "nothing new".
            answers = []
            page.on("response", lambda r: answers.append(r) if r.status == 200 and "/echo" in r.url else None)
            flat_row.click()
            wait_row_saved(page, "Wifi")
            poll(page, lambda: len(answers) > 0)
            assert answers[0].json().get("same") is True, answers[0].text()[:200]
            assert f"group={FLAT_GID}" in page.url, page.url
            # The link Telegram opened the app with (the totals screen) is not replayed in the new group.
            page.wait_for_timeout(300)
            assert not page.is_visible("#sheet-totals")
            page.click("#groups-btn")
            page.click('#groups-list .g-row:has-text("Goa")')
            wait_text(page, "#summary", "Overall")
            assert not page.is_visible("#sheet-totals")
            ctx.close()

            # The home-screen app starts on Groups, opens any group with no internet, and whichever
            # group is open sends what waited in the others.
            ctx = new_context(sw=True)
            ctx.add_init_script("Object.defineProperty(navigator, 'standalone', { get: () => true });")
            page = track(ctx.new_page(), "groups-home", expect_fail=True)
            page.goto(home.replace("#install", ""))
            wait_text(page, "#summary", "Overall")
            assert not page.is_visible("#sheet-groups"), "first ever open: the list of groups is not known yet"
            poll(page, lambda: shell_cached(page), timeout=15)
            poll(page, lambda: page.evaluate(has_copy % FLAT_GID), timeout=15)
            # A reload is the same launch (the phone bringing the app back): it stays in the group.
            page.reload()
            wait_text(page, "#summary", "Overall")
            assert not page.is_visible("#sheet-groups")
            # Opened again from the home screen: a new launch starts on Groups.
            page.close()
            page = track(ctx.new_page(), "groups-home", expect_fail=True)
            page.goto(home.replace("#install", ""))
            wait_open(page, "#sheet-groups")
            page.screenshot(path=str(STATES / "groups-home.png"))
            ctx.set_offline(True)
            page.click(f'#groups-list .g-row[data-group="{FLAT_GID}"]')
            wait_text(page, "#group-title", "Your group")
            assert feed_row(page, "Wifi").count() == 1
            assert not page.is_visible("#sheet-groups")
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-desc", "Milk")
            page.fill("#exp-amount", "60")
            page.click("#exp-save")
            wait_closed(page, "#sheet-expense")
            assert "Not sent yet" in feed_row(page, "Milk").text_content()
            page.click("#groups-btn")
            wait_text(page, f'#groups-list .g-row[data-group="{FLAT_GID}"]', "1 not sent yet")
            page.click('#groups-list .g-row:has-text("Goa")')
            wait_text(page, "#group-title", "Goa")
            page.click("#groups-btn")
            wait_text(page, f'#groups-list .g-row[data-group="{FLAT_GID}"]', "1 not sent yet")
            page.screenshot(path=str(STATES / "groups-waiting.png"))
            assert not any(e["desc"] == "Milk" for e in flat_state()["expenses"])
            ctx.set_offline(False)
            wait_text(page, "#toast", "A waiting change in another group was sent")
            assert len([e for e in flat_state()["expenses"] if e["desc"] == "Milk"]) == 1
            poll(page, lambda: "not sent yet" not in page.locator(f'#groups-list .g-row[data-group="{FLAT_GID}"]').text_content(), timeout=10)
            # Its fresh copy is fetched again, so the group opens with the expense saved.
            page.click(f'#groups-list .g-row[data-group="{FLAT_GID}"]')
            wait_row_saved(page, "Milk")
            assert len([e for e in flat_state()["expenses"] if e["desc"] == "Milk"]) == 1
            ctx.close()

            # Group photo: a phone photo becomes a small square that everyone sees, here and on Groups.
            ctx = new_context({"initData": init_riya, "theme": DARK_THEME, "dark": True})
            page = track(ctx.new_page(), "photo-fund")
            page.goto(app_url)
            wait_text(page, "#summary", "Overall")
            page.click("#settings-btn")
            wait_open(page, "#sheet-settings")
            assert text(page, "#photo-btn-title") == "Add a group photo"
            page.set_input_files("#photo-input", files=[{"name": "trip.png", "mimeType": "image/png", "buffer": wide_png(900, 600)}])
            wait_text(page, "#toast", "Group photo updated")
            poll(page, lambda: (api_state(page)["settings"].get("photo") or "").startswith("data:image/jpeg;base64,"), timeout=10)
            photo = api_state(page)["settings"]["photo"]
            assert len(photo) < 40000, len(photo)
            assert page.evaluate("() => { const i = document.querySelector('#group-tile img'); return i && i.naturalWidth === 192 && i.naturalHeight === 192; }"), "square 192px photo in the top bar"
            assert text(page, "#photo-btn-title") == "Change group photo"
            assert page.is_visible("#photo-remove")
            page.screenshot(path=str(STATES / "settings-photo.png"))

            # Invite with a link: one tap shows the group's link, Share opens Telegram's share list.
            # Not an admin yet: the steps to fix it, not an error.
            def no_admin(route):
                if route.request.method == "POST" and "invite_link" in (route.request.post_data or ""):
                    return route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": False, "needs_admin": True, "_status": 409, "error": "SplitBot has to be an admin"}))
                return route.continue_()
            page.route(api + "*", no_admin)
            page.click("#invite-btn")
            poll(page, lambda: page.is_visible("#invite-admin"), timeout=10)
            assert page.is_hidden("#invite-panel") and page.is_hidden("#settings-error")
            page.unroute(api + "*", no_admin)
            page.click("#invite-btn")
            assert page.is_hidden("#invite-admin")
            page.click("#invite-btn")
            poll(page, lambda: page.input_value("#invite-link") == "https://telegram.me/+LocalInvite", timeout=10)
            assert page.is_visible("#invite-share") and page.is_hidden("#invite-admin")
            page.screenshot(path=str(STATES / "invite-link.png"))
            page.click("#invite-share")
            poll(page, lambda: any("t.me/share/url" in u and "LocalInvite" in u for u in tg(page)["opened"] + tg(page).get("tgLinks", [])))
            page.click("#invite-btn")
            assert page.is_hidden("#invite-panel")

            # Group fund: put money in, change it, remove it, and pay an expense from it.
            page.locator("#set-kitty-h").scroll_into_view_if_needed()
            page.select_option("#kitty-member", "103")
            page.fill("#kitty-amt", "1500")
            page.click("#kitty-form button[type=submit]")
            wait_text(page, "#toast", "put in the group fund")
            poll(page, lambda: page.locator('#kitty-list [data-topup]:has-text("Priya")').count() == 1, timeout=10)
            poll(page, lambda: not page.locator('#kitty-list [data-topup]:has-text("Priya")').get_attribute("data-topup").startswith("tmp"), timeout=10)
            page.click('#kitty-list [data-topup]:has-text("Priya")')
            assert page.evaluate("() => document.activeElement && document.activeElement.id") == "topup-amt"
            page.fill("#topup-amt", "900")
            page.screenshot(path=str(STATES / "fund-edit.png"))
            page.press("#topup-amt", "Enter")
            wait_text(page, "#toast", "Changed to")
            poll(page, lambda: any(c["member_id"] == "103" and c["amount_paise"] == 90000 and not c["undone"] for c in api_state(page)["kitty"]["contributions"].values()), timeout=10)
            page.screenshot(path=str(STATES / "fund-list.png"))
            page.click('#kitty-list [data-topup]:has-text("Priya")')
            page.click("#kitty-list [data-topup-del]")
            wait_text(page, "#toast", "Removed")
            poll(page, lambda: not any(c["member_id"] == "103" and not c["undone"] for c in api_state(page)["kitty"]["contributions"].values()), timeout=10)
            assert page.locator('#kitty-list [data-topup]:has-text("Priya")').count() == 0
            assert_no_overflow(page, "settings with photo and fund")
            tg_back(page)
            wait_closed(page, "#sheet-settings")

            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-desc", "Firewood")
            page.fill("#exp-amount", "600")
            page.click("#exp-payer-btn")
            wait_open(page, "#sheet-payer")
            page.click(f'#payer-list [data-payer="__fund__"]')
            wait_closed(page, "#sheet-payer")
            assert text(page, "#exp-payer-btn") == "the group fund"
            tg_main(page)
            wait_row_saved(page, "Firewood")
            fw = next(e for e in api_state(page)["expenses"] if e["desc"] == "Firewood")
            assert fw["from_kitty"] is True and fw["payer_id"] == "", fw
            assert "Group fund paid" in feed_row(page, "Firewood").text_content()

            # The Groups screen shows the photo too.
            page.click("#groups-btn")
            wait_open(page, "#sheet-groups")
            assert page.locator(f'#groups-list .g-row[data-group="{GID}"] .group-tile img').count() == 1
            page.screenshot(path=str(STATES / "groups-photo.png"))
            page.click("#groups-close")
            page.click("#settings-btn")
            wait_open(page, "#sheet-settings")
            page.click("#photo-remove")
            wait_text(page, "#toast", "Group photo removed")
            poll(page, lambda: page.locator("#group-tile img").count() == 0)
            poll(page, lambda: not api_state(page)["settings"].get("photo"), timeout=10)
            ctx.close()

            # Personal app link: Riya sends Mom (added by name) her own link; Mom opens it in
            # iPhone Safari with no Telegram, gets the install steps, and adds an expense.
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "applink-riya")
            page.goto(app_url)
            wait_text(page, "#summary", "Overall")
            page.click("#settings-btn")
            wait_open(page, "#sheet-settings")
            page.fill("#new-member-name", "Mom")
            page.click('#member-form button[type="submit"]')
            wait_text(page, "#member-list", "Mom")
            page.click('#member-list [data-member]:has-text("Mom")')
            wait_open(page, "#sheet-member")
            assert "Send Mom the app link" in text(page, "#applink-btn")
            page.click("#applink-btn")
            page.wait_for_selector("#applink-panel:not([hidden])")
            link = page.input_value("#applink-input")
            assert "&k=P" in link and link.endswith("#install"), link
            page.click("#applink-wa")
            assert any(u.startswith("https://wa.me/?text=") for u in tg(page)["opened"]), tg(page)["opened"]
            assert "Make a new link" in text(page, "#applink-btn")
            ctx.close()

            iphone = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
                      "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")
            ctx = browser.new_context(viewport=MOBILE, reduced_motion="reduce", service_workers="block", user_agent=iphone)
            page = track(ctx.new_page(), "applink-mom")
            page.goto(link)
            wait_text(page, "#summary", "Overall")
            wait_open(page, "#sheet-install")
            steps = text(page, "#install-steps")
            assert "Open in Safari" in steps and "Add to Home Screen" in steps, steps
            page.screenshot(path=str(STATES / "applink-install.png"))
            page.keyboard.press("Escape")
            wait_closed(page, "#sheet-install")
            assert page.is_visible("#groups-btn"), "app-only people have a Groups list too"
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            page.fill("#exp-desc", "Vegetables")
            page.fill("#exp-amount", "600")
            page.click("#exp-save")
            wait_row_saved(page, "Vegetables")
            page.click("#settings-btn")
            wait_open(page, "#sheet-settings")
            assert page.is_hidden("#invite-btn") and page.is_hidden("#set-danger-sec")
            page.screenshot(path=str(STATES / "applink-mom-settings.png"))
            mom_ctx, mom = ctx, page

            # Mom is in a second group too: Riya adds it to the app Mom already has. No new link.
            G2 = "-100777"
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            page = track(ctx.new_page(), "applink-second-group")
            page.goto(app_url)
            wait_text(page, "#summary", "Overall")
            assert api_post(page, {"action": "add_member", "name": "Mom"}, gid=G2)["ok"]
            page.goto(app_url.replace(f"group={GID}", f"group={G2}"))
            wait_text(page, "#summary", "Overall")
            page.click("#settings-btn")
            wait_open(page, "#sheet-settings")
            page.click('#member-list [data-member]:has-text("Mom")')
            wait_open(page, "#sheet-member")
            assert "already have SplitBot" in text(page, "#applink-status"), text(page, "#applink-status")
            assert "Add to Mom's app" in text(page, "#applink-same")
            page.screenshot(path=str(STATES / "applink-same-person.png"))
            page.click("#applink-same [data-person]")
            wait_text(page, "#toast", "will see this group")
            assert page.is_hidden("#applink-same") and page.is_hidden("#applink-panel")
            ctx.close()

            # Mom's one app now lists both groups and opens the new one.
            mom.reload()
            wait_text(mom, "#summary", "Overall")
            mom.click("#groups-btn")
            wait_open(mom, "#sheet-groups")
            poll(mom, lambda: mom.locator("#groups-list .g-row").count() == 2)
            assert mom.is_hidden("#groups-add"), "no Telegram button for app-only people"
            mom.screenshot(path=str(STATES / "applink-mom-groups.png"))
            mom.click(f'#groups-list .g-row[data-group="{G2}"]')
            mom.wait_for_url(f"**group={G2}**")
            wait_text(mom, "#summary", "Overall")
            assert mom.is_visible("#fab-add")
            mom_ctx.close()

            # telegram.org never answers: the app still opens (it no longer waits for that script).
            ctx = new_context({"initData": init_riya, "theme": LIGHT_THEME})
            ctx.unroute("https://telegram.org/js/telegram-web-app.js")
            stuck = []
            ctx.route("https://telegram.org/js/telegram-web-app.js", lambda route: stuck.append(route))
            page = track(ctx.new_page(), "slow-telegram", expect_fail=True)
            page.goto(app_url, wait_until="domcontentloaded")
            wait_text(page, "#summary", "Overall")
            page.click("#fab-add")
            wait_open(page, "#sheet-expense")
            assert page.is_visible("#exp-save"), "own Save button when Telegram's MainButton isn't there"
            ctx.close()

            browser.close()

        if errors:
            raise AssertionError("Browser errors detected:\n" + "\n".join(errors))
        print("Playwright UI E2E passed. Screenshots:", SHOTS, "and", STATES)
    finally:
        server_proc.terminate()
        try:
            server_proc.wait(timeout=3)
        except Exception:
            server_proc.kill()


if __name__ == "__main__":
    main()
