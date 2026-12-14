"""Ephemeral development builds, scoped to the signed-in administrator."""

from dataclasses import dataclass
from hashlib import sha256
from time import monotonic
from uuid import uuid4

from aiohttp import web
from homeassistant.components import frontend, panel_custom
from homeassistant.components.http import KEY_HASS_USER, HomeAssistantView

from .discovery import ID, App


@dataclass
class Preview:
    session: str
    base: str | None
    app: App
    expires: float


def remove(host, key):
    preview = host.previews.pop(key)
    path = preview.app.info["panel"]["path"]
    frontend.async_remove_panel(host.hass, path)
    host.hass.bus.async_fire("app_host_changed")


def expire(host):
    now = monotonic()
    for key, preview in list(host.previews.items()):
        app = host.apps.get(key[1])
        if (
            app.info["revision"] if app else None
        ) != preview.base or preview.expires <= now:
            remove(host, key)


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
        if not ID.fullmatch(app_id):
            raise web.HTTPBadRequest()
        try:
            data = await request.json()
        except ValueError as err:
            raise web.HTTPBadRequest() from err
        if (
            not isinstance(data, dict)
            or not isinstance(data.get("session"), str)
            or not data["session"]
        ):
            raise web.HTTPBadRequest()
        async with self.host.lock:
            if not self.host.cancel:
                raise web.HTTPServiceUnavailable()
            expire(self.host)
            return await self.publish(user.id, app_id, data)

    async def publish(self, owner, app_id, data):
        key = (owner, app_id)
        host = self.host
        session = data["session"]
        old = host.previews.get(key)
        if old and old.session != session and old.expires > monotonic():
            raise web.HTTPConflict(text="Another development session is active")
        if data.get("stop"):
            if old:
                remove(host, key)
            return web.json_response({"stopped": True})
        installed = host.apps.get(app_id)
        if installed and installed.info["module"]:
            raise web.HTTPConflict(text="Legacy cards cannot be previewed")
        base = installed.info["revision"] if installed else None
        if data.get("revision") != base:
            raise web.HTTPConflict(
                text="Production changed; restart the development session"
            )
        code = data.get("code")
        if code is None and old:
            old.expires = monotonic() + 90
            if isinstance(data.get("error"), str):
                old.app.info["error"] = data["error"][:2000]
                host.hass.bus.async_fire("app_host_changed")
            return web.json_response({"active": True})
        if not isinstance(code, str) or not code.strip():
            raise web.HTTPConflict(text="Preview expired; restart npm run dev")
        body = code.encode()
        revision = sha256(body).hexdigest()
        options = data.get("preview", {})
        if not isinstance(options, dict):
            raise web.HTTPBadRequest()
        path = old.app.info["panel"]["path"] if old else "app-dev-" + uuid4().hex
        preview_id = "@" + path
        info = {
            "id": preview_id,
            "sourceId": app_id,
            "name": app_id,
            "revision": revision,
            "panel": {"path": path},
            "cards": [],
            "preview": options,
            "admin_only": True,
            "module": False,
        }
        files = installed.files if installed else {}
        app = App(info, {**files, "entry": body}, ())
        if not old:
            await panel_custom.async_register_panel(
                host.hass,
                frontend_url_path=path,
                webcomponent_name="app-host-panel",
                sidebar_title=None if options.get("inPlace") else f"{app_id} (Dev)",
                sidebar_icon="mdi:code-tags",
                config={"appId": preview_id},
                module_url=host.module,
                require_admin=True,
                trust_external=True,
            )
        host.previews[key] = Preview(session, base, app, monotonic() + 90)
        if not old or old.app.info != info:
            host.hass.bus.async_fire("app_host_changed")
        return web.json_response(
            {"revision": revision, "path": path}, headers={"Cache-Control": "no-store"}
        )
