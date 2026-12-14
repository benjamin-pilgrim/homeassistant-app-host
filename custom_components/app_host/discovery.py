"""Read complete deployments off the HA event loop. Never expose arbitrary paths."""

import json
import re
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path

ID = re.compile(r"[a-z][a-z0-9_-]{0,62}")
TAG = re.compile(r"[a-z][a-z0-9]*(-[a-z0-9]+)+")


@dataclass(frozen=True)
class App:
    info: dict
    files: dict[str, bytes]
    stamp: tuple


def _file(folder, name):
    if not isinstance(name, str) or not re.fullmatch(r"[\w.-]+(/[\w.-]+)*", name):
        raise ValueError("Invalid asset path")
    path = folder
    for part in name.split("/"):
        path = path / part
        if part.startswith(".") or path.is_symlink():
            raise ValueError("Hidden files and links are not allowed")
    if not path.is_file() or path.stat().st_nlink != 1:
        raise ValueError(f"Missing or linked file: {name}")
    return path


def _stamp(paths):
    return tuple(
        (k, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
        for k, p in paths.items()
        for s in (p.stat(),)
    )


def _load(folder, key, previous, loose=False):
    if not ID.fullmatch(key):
        raise ValueError("Invalid app directory or card filename")
    if loose:
        data = {"type": "module", "entrypoint": key + ".js"}
    else:
        text = _file(folder, "app.json").read_text("utf-8")
        data = json.loads(text)
        if not isinstance(data, dict) or data.get("id", key) != key:
            raise ValueError("App id must match its directory")
    name = data.get("name", key)
    admin = data.get("admin_only", False)
    if not isinstance(name, str) or not name or not isinstance(admin, bool):
        raise ValueError("Invalid name or admin_only")
    kind = data.get("type")
    if kind not in (None, "module", "panel", "card"):
        raise ValueError("Invalid app type")
    panel = data.get("panel")
    if kind == "panel":
        panel = {k: data[k] for k in ("path", "icon", "sidebar") if k in data}
    if panel is not None:
        if not isinstance(panel, dict) or not ID.fullmatch(panel.get("path", key)):
            raise ValueError("Invalid panel")
        if not isinstance(panel.get("sidebar", True), bool) or not isinstance(
            panel.get("icon", ""), str
        ):
            raise ValueError("Invalid sidebar or icon")
        panel = {
            "path": panel.get("path", key),
            "icon": panel.get("icon", "mdi:apps"),
            "sidebar": panel.get("sidebar", True),
        }
    cards = data.get("cards", [])
    if kind == "card":
        cards = [
            {
                "element": data["element"],
                "name": name,
                "description": data.get("description", ""),
            }
        ]
    if not isinstance(cards, list) or (
        not cards and panel is None and kind != "module"
    ):
        raise ValueError("Expected a panel, cards or a self-registering module")
    for card in cards:
        if (
            not isinstance(card, dict)
            or not TAG.fullmatch(card["element"])
            or card["element"] == "app-host-panel"
            or not isinstance(card.get("name", name), str)
            or not isinstance(card.get("description", ""), str)
        ):
            raise ValueError("Invalid card definition")
    assets = data.get("assets", {})
    if not isinstance(assets, dict) or any(
        not ID.fullmatch(k) or k == "entry" for k in assets
    ):
        raise ValueError("Assets must map unique aliases to relative files")
    files = {"entry": data.get("entrypoint", "index.js"), **assets}
    paths = {k: _file(folder, v) for k, v in files.items()}
    stamp = (json.dumps(data, sort_keys=True), _stamp(paths))
    if previous and previous.stamp == stamp:
        return previous
    # Keep a consistent snapshot for the lifetime of the revision, even during uploads.
    blobs = {k: p.read_bytes() for k, p in paths.items()}
    if not blobs["entry"].strip() or _stamp(paths) != stamp[1]:
        raise ValueError("Incomplete deployment")
    blobs["entry"].decode("utf-8")
    revision = sha256(stamp[0].encode())
    for k in sorted(blobs):
        revision.update(sha256(blobs[k]).digest())
    info = {
        "id": key,
        "name": name,
        "admin_only": admin,
        "panel": panel,
        "cards": cards,
        "module": kind == "module",
        "revision": revision.hexdigest(),
    }
    return App(info, blobs, stamp)


def scan(root: Path, current):
    root.mkdir(mode=0o700, exist_ok=True)
    if root.is_symlink():
        raise ValueError("App directory must not be a symlink")
    candidates = [
        (p, p.name, False)
        for p in root.iterdir()
        if p.is_dir() and p.name != "cards" and not p.name.startswith(".")
    ]
    loose = root / "cards"
    if loose.is_dir() and not loose.is_symlink():
        candidates.extend(
            (loose, p.stem, True)
            for p in loose.glob("*.js")
            if not p.name.startswith(".")
        )
    apps = {}
    errors = {}
    for folder, key, single in sorted(candidates):
        if folder.is_symlink():
            continue
        try:
            if key in apps:
                raise ValueError("Duplicate application id")
            apps[key] = _load(folder, key, current.get(key), single)
        except (OSError, ValueError, TypeError, KeyError) as err:
            errors[key] = str(err)
            if key in current:
                apps[key] = current[key]
    return apps, errors
