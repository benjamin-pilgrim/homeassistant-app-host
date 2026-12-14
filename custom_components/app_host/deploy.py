"""Admin-only deployment of standalone bundles. Assets stay on the server."""

import json
import os
import tempfile
from pathlib import Path

from aiohttp import web
from homeassistant.components import frontend
from homeassistant.components.http import KEY_HASS_USER, HomeAssistantView

from .discovery import ID, _file, _load


def _replace(path: Path, body: bytes):
    with tempfile.NamedTemporaryFile(
        dir=path.parent, prefix=".upload-", delete=False
    ) as f:
        try:
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def _publish(root, key, manifest, code, previous, expected):
    if root.is_symlink():
        raise ValueError("Invalid application root")
    loose = manifest is None
    folder = root / ("cards" if loose else key)
    if folder.is_symlink():
        raise ValueError("Linked directories are not supported")
    if loose:
        folder.mkdir(mode=0o700, exist_ok=True)
    entry = key + ".js" if loose else manifest.get("entrypoint", "index.js")
    if (
        not isinstance(entry, str)
        or "/" in entry
        or entry.startswith(".")
        or not entry.endswith((".js", ".mjs"))
    ):
        raise ValueError("Use a top-level .js or .mjs entrypoint")
    if previous:
        if previous.info["revision"] != expected:
            raise ValueError("Stale revision; rebuild against the current app")
        if loose != (root / "cards" / (key + ".js")).is_file():
            raise ValueError("App type conflicts with an existing installation")
        current = _load(folder, key, previous, loose)
        if current.info["revision"] != expected:
            raise ValueError("Files changed on the server; retry after discovery")
        if (
            not loose
            and json.loads(_file(folder, "app.json").read_text("utf-8")) != manifest
        ):
            raise ValueError(
                "Manifest differs from the installation; update app.json on the host first"
            )
        if current.files["entry"] != code:
            _replace(_file(folder, entry), code)
        return
    if (
        expected is not None
        or (root / key).exists()
        or (root / "cards" / (key + ".js")).exists()
    ):
        raise ValueError("App already exists on disk or was removed during deployment")
    if loose:
        _replace(folder / entry, code)
        return
    if manifest.get("assets"):
        raise ValueError("Provision apps with private assets on the server first")
    with tempfile.TemporaryDirectory(dir=root, prefix=".publish-") as tmp:
        staged = Path(tmp) / key
        staged.mkdir(mode=0o700)
        (staged / "app.json").write_text(json.dumps(manifest), "utf-8")
        (staged / entry).write_bytes(code)
        _load(staged, key, None)
        staged.rename(folder)


class Deploy(HomeAssistantView):
    url = "/api/app_host/deploy/{app_id}"
    name = "api:app_host:deploy"
    requires_auth = True

    def __init__(self, host):
        self.host = host

    async def post(self, request, app_id):
        if not request.headers.get("Authorization", "").startswith("Bearer "):
            raise web.HTTPUnauthorized()
        if not request[KEY_HASS_USER].is_admin:
            raise web.HTTPForbidden()
        if not ID.fullmatch(app_id) or app_id == "cards":
            raise web.HTTPBadRequest(text="Invalid app id")
        if request.content_type != "application/json":
            raise web.HTTPUnsupportedMediaType()
        try:
            payload = await request.json()
            if not isinstance(payload, dict):
                raise TypeError
            source = payload["code"]
            manifest = payload["manifest"]
            if not isinstance(source, str) or not source.strip() or "\0" in source:
                raise ValueError
            if manifest is not None and not isinstance(manifest, dict):
                raise ValueError
            code = source.encode()
        except (KeyError, TypeError, ValueError) as err:
            raise web.HTTPBadRequest(
                text="Expected JavaScript code and a manifest or null"
            ) from err
        host = self.host
        async with host.lock:
            if not host.cancel:
                raise web.HTTPServiceUnavailable()
            old = host.apps.get(app_id)
            if not old and manifest is not None:
                panel = (
                    manifest
                    if manifest.get("type") == "panel"
                    else manifest.get("panel")
                )
                if isinstance(panel, dict):
                    path = panel.get("path", app_id)
                    if isinstance(path, str) and frontend.async_panel_exists(
                        host.hass, path
                    ):
                        raise web.HTTPConflict(text="Panel path already registered")
                cards = (
                    [manifest]
                    if manifest.get("type") == "card"
                    else manifest.get("cards", [])
                )
                tags = {
                    c["element"]
                    for app in host.apps.values()
                    for c in app.info["cards"]
                }
                if not isinstance(cards, list):
                    raise web.HTTPBadRequest(text="Invalid cards")
                for card in cards:
                    if not isinstance(card, dict) or not isinstance(
                        card.get("element"), str
                    ):
                        raise web.HTTPBadRequest(text="Invalid card")
                    if card["element"] in tags:
                        raise web.HTTPConflict(text="Card already registered")
                    tags.add(card["element"])
            try:
                await host.hass.async_add_executor_job(
                    _publish,
                    host.root,
                    app_id,
                    manifest,
                    code,
                    old,
                    payload.get("revision"),
                )
            except (ValueError, KeyError, TypeError, OSError) as err:
                raise web.HTTPConflict(text=str(err)) from err
        await host.refresh()
        installed = host.apps.get(app_id)
        if not installed or installed.files["entry"] != code:
            raise web.HTTPConflict(
                text=host.errors.get(app_id, "Deployment superseded")
            )
        return web.json_response(
            {"revision": installed.info["revision"], "changed": old is not installed},
            headers={"Cache-Control": "no-store"},
        )
