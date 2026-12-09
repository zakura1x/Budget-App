"""PUT/PATCH/DELETE tunnelled through POST for IIS (method_override.py)."""

from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route
from starlette.testclient import TestClient

from app.core.middleware.method_override import MethodOverrideMiddleware


async def echo(request):
    return PlainTextResponse(request.method)


app = Starlette(routes=[Route("/x", echo, methods=["GET", "POST", "PUT", "PATCH", "DELETE"])])
app.add_middleware(MethodOverrideMiddleware)
client = TestClient(app)


def test_post_becomes_the_named_verb():
    for verb in ("PUT", "PATCH", "DELETE", "delete"):
        assert client.post("/x", headers={"X-HTTP-Method-Override": verb}).text == verb.upper()


def test_only_a_post_is_overridden_and_only_to_a_write():
    assert client.get("/x", headers={"X-HTTP-Method-Override": "DELETE"}).text == "GET"
    assert client.post("/x", headers={"X-HTTP-Method-Override": "GET"}).text == "POST"
    assert client.post("/x").text == "POST"
