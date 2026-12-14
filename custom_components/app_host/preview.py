"""Ephemeral development builds, scoped to the signed-in administrator."""

from dataclasses import dataclass
from hashlib import sha256
from time import monotonic

from aiohttp import web
from homeassistant.components.http import KEY_HASS_USER, HomeAssistantView

from .discovery import App


@dataclass
class Preview:
    session: str
    base: str
    app: App
    expires: float


def expire(host):
    now = monotonic()
    for key, preview in list(host.previews.items()):
        app = host.apps.get(key[1])
        if not app or app.info["revision"] != preview.base or preview.expires <= now:
            del host.previews[key]
            host.hass.bus.async_fire("app_host_changed")


class PreviewView(HomeAssistantView):
    url = "/api/app_host/preview/{app_id}"
    name = "api:app_host:preview"
    requires_auth = True

    def __init__(self, host):
        self.host = host

    async def post(self, request, app_id):
        user = request[KEY_HASS_USER]
        if not user.is_admin or not request.headers.get("Authorization", "").startswith(
            "Bearer "
        ):
            raise web.HTTPForbidden()
        if request.content_type != "application/json":
            raise web.HTTPUnsupportedMediaType()
        data = await request.json()
        if (
            not isinstance(data, dict)
            or not isinstance(data.get("session"), str)
            or not data["session"]
        ):
            raise web.HTTPBadRequest()
        key = (user.id, app_id)
        host = self.host
        session = data["session"]
        old = host.previews.get(key)
        if old and old.session != session and old.expires > monotonic():
            raise web.HTTPConflict(text="Another development session is active")
        if data.get("stop"):
            if old:
                del host.previews[key]
                host.hass.bus.async_fire("app_host_changed")
            return web.json_response({"stopped": True})
        installed = host.apps.get(app_id)
        if not installed or installed.info["module"]:
            raise web.HTTPConflict(
                text="Deploy a hosted app before starting Fast Refresh"
            )
        base = installed.info["revision"]
        if data.get("revision") != base:
            raise web.HTTPConflict(
                text="Production changed; restart the development session"
            )
        code = data.get("code")
        if code is None and old:
            old.expires = monotonic() + 90
            return web.json_response({"active": True})
        if not isinstance(code, str) or not code.strip():
            raise web.HTTPConflict(text="Preview expired; restart npm run dev")
        body = code.encode()
        revision = sha256(body).hexdigest()
        info = {**installed.info, "revision": revision, "production": base}
        app = App(info, {**installed.files, "entry": body}, ())
        host.previews[key] = Preview(session, base, app, monotonic() + 90)
        if not old or old.app.info["revision"] != revision:
            host.hass.bus.async_fire("app_host_changed")
        return web.json_response(
            {"revision": revision}, headers={"Cache-Control": "no-store"}
        )
