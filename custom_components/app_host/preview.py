"""Ephemeral development builds, scoped to the signed-in administrator."""

import json
from dataclasses import dataclass
from hashlib import sha256
from time import monotonic
from uuid import uuid4

import voluptuous as vol
from aiohttp import web
from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import KEY_HASS_USER, HomeAssistantView
from homeassistant.core import callback

from .discovery import ID, App


@dataclass
class Preview:
    session: str
    base: str | None
    app: App
    expires: float
    modules: dict


@websocket_api.websocket_command(
    {
        vol.Required("type"): "app_host/modules",
        vol.Required("app"): str,
        vol.Required("revision"): str,
        vol.Required("known"): {str: str},
    }
)
@websocket_api.require_admin
@callback
def modules_command(hass, connection, msg):
    host = hass.data["app_host"]
    preview = host.previews.get((connection.user.id, msg["app"]))
    if (
        not preview
        or preview.expires <= monotonic()
        or preview.app.info["revision"] != msg["revision"]
    ):
        connection.send_error(msg["id"], "not_found", "Preview changed or expired")
        return
    connection.send_result(
        msg["id"],
        {
            "files": list(preview.modules),
            "changed": {
                name: item
                for name, item in preview.modules.items()
                if msg["known"].get(name) != item["hash"]
            },
        },
    )


def apply_delta(old, delta):
    if not isinstance(delta, dict) or not isinstance(delta.get("changed"), dict):
        raise web.HTTPBadRequest()
    if delta.get("parent") and (not old or delta["parent"] != old.app.info["revision"]):
        raise web.HTTPConflict(text="Module snapshot changed; restart preview")
    files = delta.get("files")
    if (
        not isinstance(files, list)
        or len(files) > 2048
        or not all(isinstance(n, str) for n in files)
    ):
        raise web.HTTPBadRequest()
    modules = {}
    for name in files:
        if name in delta["changed"]:
            item = delta["changed"][name]
            if (
                not isinstance(item, dict)
                or not isinstance(item.get("code"), str)
                or not isinstance(item.get("imports"), list)
            ):
                raise web.HTTPBadRequest()
            digest = sha256(json.dumps(item, ensure_ascii=False).encode()).hexdigest()
            modules[name] = {**item, "hash": digest}
        elif old and delta.get("parent") and name in old.modules:
            modules[name] = old.modules[name]
        else:
            raise web.HTTPBadRequest()
    if (
        not isinstance(delta.get("entry"), str)
        or delta["entry"] not in modules
        or sum(len(item["code"]) for item in modules.values()) > 16_000_000
    ):
        raise web.HTTPBadRequest()
    return modules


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
        modules = {}
        if "delta" in data:
            modules = apply_delta(old, data["delta"])
            code = json.dumps(
                [data["delta"]["entry"], {k: v["hash"] for k, v in modules.items()}],
                sort_keys=True,
            )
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
        if modules:
            info["entryModule"] = data["delta"]["entry"]
        app = App(info, {**files, "entry": b"" if modules else body}, ())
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
        host.previews[key] = Preview(session, base, app, monotonic() + 90, modules)
        if not old or old.app.info != info:
            host.hass.bus.async_fire("app_host_changed")
        return web.json_response(
            {"revision": revision, "path": path}, headers={"Cache-Control": "no-store"}
        )
