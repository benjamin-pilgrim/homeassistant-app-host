"""Host private native cards and panels without a public static route."""

import asyncio
import logging
from base64 import b64encode
from datetime import timedelta
from pathlib import Path

from aiohttp import web
from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import KEY_HASS_USER, HomeAssistantView
from homeassistant.components.lovelace import LOVELACE_DATA
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.helpers.service import async_register_admin_service

from .deploy import Deploy
from .discovery import scan
from .preview import PreviewView, expire, modules_command, remove

DOMAIN = "app_host"
LOGGER = logging.getLogger(__name__)
HEADERS = {
    "Cache-Control": "private, no-store",
    "Vary": "Authorization",
    "X-Content-Type-Options": "nosniff",
}


LOADER = b"""// app-host
const h = document.querySelector('home-assistant').hass;
const r = await h.fetchWithAuth('/api/app_host/runtime', {cache:'no-store',redirect:'error'});
if (!r.ok) throw Error(`App Host: ${r.status}`);
const url = URL.createObjectURL(new Blob([await r.arrayBuffer()],{type:'text/javascript'}));
try { await import(url); } finally { URL.revokeObjectURL(url); }
"""
MODULE = "data:text/javascript;base64," + b64encode(LOADER).decode("ascii")


class PrivateView(HomeAssistantView):
    requires_auth = True

    def __init__(self, host):
        self.host = host

    def visible(self, request):
        if not request.headers.get("Authorization", "").startswith("Bearer "):
            raise web.HTTPUnauthorized()
        user = request[KEY_HASS_USER]
        result = {
            key: app
            for key, app in self.host.apps.items()
            if user.is_admin or not app.info["admin_only"]
        }
        if user.is_admin:
            for (owner, _), preview in self.host.previews.items():
                if owner == user.id:
                    result[preview.app.info["id"]] = preview.app
        return result


class Catalog(PrivateView):
    url = "/api/app_host/apps"
    name = "api:app_host:apps"

    async def get(self, request):
        apps = self.visible(request)
        return web.json_response([app.info for app in apps.values()], headers=HEADERS)


class Runtime(PrivateView):
    url = "/api/app_host/runtime"
    name = "api:app_host:runtime"

    async def get(self, request):
        self.visible(request)
        return web.Response(
            body=self.host.runtime,
            content_type="application/octet-stream",
            headers=HEADERS,
        )


class Asset(PrivateView):
    url = "/api/app_host/assets/{app_id}/{revision}/{asset}"
    name = "api:app_host:asset"

    async def get(self, request, app_id, revision, asset):
        app = self.visible(request).get(app_id)
        if not app or app.info["revision"] != revision or asset not in app.files:
            raise web.HTTPNotFound()
        return web.Response(
            body=app.files[asset],
            content_type="application/octet-stream",
            headers=HEADERS,
        )


class Host:
    def __init__(self, hass, runtime):
        self.hass = hass
        self.runtime = runtime
        self.module = MODULE
        self.root = Path(hass.config.path("apps"))
        self.lock = asyncio.Lock()
        self.apps = {}
        self.previews = {}
        self.errors = {}
        self.panels = {}
        self.pending = None
        self.cancel = None

    async def refresh(self, event=None):
        async with self.lock:
            if event is not None and not self.cancel:
                return
            expire(self)
            apps, errors = await self.hass.async_add_executor_job(
                scan, self.root, self.apps
            )
            # Prefer existing owners if a new manifest conflicts with an active tag/path.
            tags, paths = set(), set()
            for key in sorted(apps, key=lambda k: k not in self.apps):
                info = apps[key].info
                names = [c["element"] for c in info["cards"]]
                path = info["panel"] and info["panel"]["path"]
                if (
                    len(set(names)) != len(names)
                    or tags.intersection(names)
                    or (
                        path
                        and (
                            path in paths
                            or (
                                path not in self.panels
                                and frontend.async_panel_exists(self.hass, path)
                            )
                        )
                    )
                ):
                    errors[key] = "Conflicting card name or panel path"
                    del apps[key]
                    continue
                tags.update(names)
                if path:
                    paths.add(path)
            if errors != self.errors:
                for key, reason in errors.items():
                    LOGGER.error("Cannot load %s: %s", key, reason)
                self.errors = errors
            if all(self.apps.get(k) is v for k, v in apps.items()) and len(apps) == len(
                self.apps
            ):
                self.pending = None
                return
            revisions = {k: a.info["revision"] for k, a in apps.items()}
            if event is not None and revisions != self.pending:
                self.pending = revisions
                return
            self.pending = None
            desired = {
                a.info["panel"]["path"]: (
                    k,
                    a.info["name"],
                    a.info["panel"],
                    a.info["admin_only"],
                )
                for k, a in apps.items()
                if a.info["panel"]
            }
            for path in list(self.panels):
                if desired.get(path) != self.panels[path]:
                    frontend.async_remove_panel(self.hass, path)
                    del self.panels[path]
            for path, spec in desired.items():
                if path not in self.panels:
                    key, name, panel, admin = spec
                    await panel_custom.async_register_panel(
                        self.hass,
                        frontend_url_path=path,
                        webcomponent_name="app-host-panel",
                        sidebar_title=name if panel["sidebar"] else None,
                        sidebar_icon=panel["icon"],
                        config={"appId": key},
                        module_url=self.module,
                        require_admin=admin,
                        trust_external=True,
                    )
                    self.panels[path] = spec
            self.apps = apps
            expire(self)
            self.hass.bus.async_fire("app_host_changed")

    async def install(self):
        resources = self.hass.data[LOVELACE_DATA].resources
        await resources.async_get_info()
        if not any(r["url"] == self.module for r in resources.async_items()):
            if not hasattr(resources, "async_create_item"):
                raise ValueError("App Host requires storage-mode Lovelace resources")
            await resources.async_create_item(
                {"res_type": "module", "url": self.module}
            )
        await self.refresh()
        self.cancel = async_track_time_interval(
            self.hass, self.refresh, timedelta(seconds=3)
        )

        async def reload_apps(call):
            await self.refresh()

        async_register_admin_service(self.hass, DOMAIN, "reload", reload_apps)

    async def stop(self):
        self.cancel()
        self.cancel = None
        self.hass.services.async_remove(DOMAIN, "reload")
        async with self.lock:
            for path in self.panels:
                frontend.async_remove_panel(self.hass, path)
            self.apps.clear()
            for key in list(self.previews):
                remove(self, key)
            self.panels.clear()
            self.hass.bus.async_fire("app_host_changed")
        resources = self.hass.data[LOVELACE_DATA].resources
        for item in resources.async_items():
            if item["url"] == self.module:
                await resources.async_delete_item(item["id"])


async def async_setup(hass, config):
    runtime = Path(__file__).with_name("bootstrap.js")
    host = hass.data[DOMAIN] = Host(
        hass, await hass.async_add_executor_job(runtime.read_bytes)
    )
    hass.http.register_view(Runtime(host))
    hass.http.register_view(Catalog(host))
    hass.http.register_view(Asset(host))
    hass.http.register_view(Deploy(host))
    hass.http.register_view(PreviewView(host))
    websocket_api.async_register_command(hass, modules_command)
    return True


async def async_setup_entry(hass, entry):
    await hass.data[DOMAIN].install()
    return True


async def async_unload_entry(hass, entry):
    await hass.data[DOMAIN].stop()
    return True
