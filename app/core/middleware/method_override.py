"""PUT / PATCH / DELETE tunnelled through POST.

The production IIS refuses those verbs before they reach uvicorn (WebDAV /
request filtering on the shared host), so `frontend/src/lib/api.ts` sends every
one of them as POST with `X-HTTP-Method-Override: <verb>`. This puts the real
verb back before anything else - rate limit, logging, the CSRF guard, routing -
sees the request, so the routes keep their own verbs.

Only a POST may be overridden, and only to one of the three: a GET can never be
turned into a write.
"""

from starlette.types import ASGIApp, Receive, Scope, Send

HEADER = b"x-http-method-override"
ALLOWED = {"PUT", "PATCH", "DELETE"}


class MethodOverrideMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["method"] == "POST":
            for name, value in scope["headers"]:
                if name == HEADER:
                    verb = value.decode("latin-1").strip().upper()
                    if verb in ALLOWED:
                        scope = {**scope, "method": verb}
                    break
        await self.app(scope, receive, send)
