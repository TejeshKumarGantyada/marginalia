"""Optional password login, for running Marginalia on a server reachable from the internet.

Off unless MARGINALIA_PASSWORD is set in .env (so the PC setup is unchanged).
After logging in, the browser keeps a cookie for a year; changing the password logs every device out.
Unauthenticated requests get 401: /api/* as JSON, pages as the login form (401 so the offline
service worker never caches the login form in place of the app)."""
import asyncio
import hashlib
import hmac
import html
import secrets
import time

from fastapi import Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse

from . import config

COOKIE = "marginalia_auth"
PUBLIC = {"/login", "/logout", "/manifest.webmanifest", "/icon.svg", "/favicon.ico"}
_fails: dict[str, list[float]] = {}  # ip -> recent failure times
MAX_FAILS, WINDOW = 8, 15 * 60


def enabled() -> bool:
    return bool(config.PASSWORD)


def _secret() -> bytes:
    f = config.DATA / ".auth_secret"
    if not f.exists():
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(secrets.token_hex(32))
    return f.read_text().strip().encode()


def _token() -> str:
    return hmac.new(_secret(), config.PASSWORD.encode(), hashlib.sha256).hexdigest()


def _ok(request: Request) -> bool:
    c = request.cookies.get(COOKIE, "")
    return bool(c) and hmac.compare_digest(c, _token())


def _safe_next(n: str) -> str:
    return n if n.startswith("/") and not n.startswith("//") and "\\" not in n else "/"


PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Marginalia</title>
<link rel="icon" href="/icon.svg"><link rel="manifest" href="/manifest.webmanifest">
<style>body{{font-family:Georgia,serif;background:#f6f1e7;color:#2b2520;display:grid;place-items:center;min-height:100vh;margin:0}}
form{{background:#fffaf0;padding:2rem;border-radius:12px;box-shadow:0 2px 12px #0002;width:min(20rem,85vw)}}
h1{{margin:0 0 1rem;font-weight:normal}}input,button{{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;margin:.3rem 0;border-radius:6px;border:1px solid #bba}}
button{{background:#6b4f3a;color:#fff;border:0;cursor:pointer}}.err{{color:#a33;font-size:.9rem}}</style></head>
<body><form method="post" action="/login"><h1>Marginalia</h1>{err}
<input type="password" name="password" placeholder="Password" autofocus required autocomplete="current-password">
<input type="hidden" name="next" value="{next}"><button>Open library</button></form></body></html>"""


def login_page(next_url="/", err="", status=200):
    e = f'<p class="err">{html.escape(err)}</p>' if err else ""
    return HTMLResponse(PAGE.format(err=e, next=html.escape(_safe_next(next_url))), status_code=status)


async def middleware(request: Request, call_next):
    if not enabled():
        return await call_next(request)
    path = request.url.path
    if path in PUBLIC or _ok(request):
        return await call_next(request)
    if path.startswith("/api/"):
        return JSONResponse({"detail": "login required"}, status_code=401)
    return login_page(path, status=401)


def install(app):
    app.middleware("http")(middleware)

    @app.get("/login", include_in_schema=False)
    async def login_form(next: str = "/"):
        return login_page(next)

    @app.post("/login", include_in_schema=False)
    async def login(request: Request):
        form = await request.form()
        pw, nxt = str(form.get("password", "")), _safe_next(str(form.get("next", "/")))
        ip = request.client.host if request.client else "?"
        now = time.time()
        recent = [t for t in _fails.get(ip, []) if now - t < WINDOW]
        if len(recent) >= MAX_FAILS:
            return login_page(nxt, "Too many wrong tries. Wait 15 minutes.", 429)
        if not enabled() or not hmac.compare_digest(pw.encode(), config.PASSWORD.encode()):
            _fails[ip] = recent + [now]
            await asyncio.sleep(1.5)
            return login_page(nxt, "Wrong password.", 401)
        _fails.pop(ip, None)
        r = RedirectResponse(nxt, status_code=303)
        r.set_cookie(COOKIE, _token(), max_age=365 * 86400, httponly=True, samesite="lax",
                     secure=request.url.scheme == "https")
        return r

    @app.get("/logout", include_in_schema=False)
    async def logout():
        r = RedirectResponse("/login", status_code=303)
        r.delete_cookie(COOKIE)
        return r

