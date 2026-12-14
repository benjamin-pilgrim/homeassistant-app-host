// app-host/bootstrap
const home = document.querySelector("home-assistant");
const live = new Set();
const owned = new Set();
const catalog = new Map();
const modules = new Map();
const legacy = new Set();
const picker = (window.customCards ??= []);

async function get(path) {
  const response = await home.hass.fetchWithAuth(`/api/app_host/${path}`, {
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) throw new Error(`App Host: HTTP ${response.status}`);
  return response;
}

function asset(app, name) {
  if (!/^[a-z][a-z0-9_-]*$/.test(name)) throw Error("Invalid asset alias");
  return get(`assets/${app.id}/${app.revision}/${name}`);
}

const graphs = new Map();
function dropGraph(id) {
  const graph = graphs.get(id);
  graphs.delete(id);
  for (const item of graph?.files.values() ?? []) URL.revokeObjectURL(item.url);
}

async function updateGraph(app, graph) {
  const old = graph.files;
  const { files, changed } = await home.hass.callWS({
    type: "app_host/modules",
    app: app.sourceId,
    revision: app.revision,
    known: Object.fromEntries(
      [...old].map(([name, item]) => [name, item.hash]),
    ),
  });
  const available = new Set(files),
    next = new Map(),
    visiting = new Set();
  // Native ESM binds import URLs at evaluation. Relink only parents of changed files.
  function link(name) {
    if (next.has(name)) return next.get(name).url;
    if (!available.has(name) || visiting.has(name))
      throw Error(`Missing or circular module: ${name}`);
    visiting.add(name);
    const prior = old.get(name);
    const item = Object.hasOwn(changed, name) ? changed[name] : prior;
    const urls = item.imports.map(([, , dep]) => link(dep));
    visiting.delete(name);
    if (item === prior && urls.every((url, i) => prior.urls[i] === url)) {
      next.set(name, prior);
      return prior.url;
    }
    let code = item.code;
    for (let i = urls.length - 1; i >= 0; i--) {
      const [start, end] = item.imports[i];
      code = code.slice(0, start) + JSON.stringify(urls[i]) + code.slice(end);
    }
    const url = URL.createObjectURL(
      new Blob([code], { type: "text/javascript" }),
    );
    next.set(name, { ...item, urls, url });
    return url;
  }
  try {
    const mod = await import(link(app.entryModule));
    if (graphs.get(app.id) !== graph) throw Error("Preview closed");
    graph.files = next;
    for (const [name, item] of old)
      if (next.get(name) !== item) URL.revokeObjectURL(item.url);
    return mod;
  } catch (error) {
    for (const [name, item] of next)
      if (old.get(name) !== item) URL.revokeObjectURL(item.url);
    throw error;
  }
}

async function load(app) {
  if (app.entryModule) {
    const graph = graphs.get(app.id) ?? {
      files: new Map(),
      pending: Promise.resolve(),
    };
    graphs.set(app.id, graph);
    graph.pending = graph.pending
      .catch(() => {})
      .then(() => updateGraph(app, graph));
    return graph.pending;
  }
  const bytes = await (await asset(app, "entry")).arrayBuffer();
  const url = URL.createObjectURL(
    new Blob([bytes], { type: "text/javascript" }),
  );
  try {
    return await import(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function bundle(app) {
  if (!modules.has(app)) {
    modules.set(
      app,
      load(app).catch((error) => {
        modules.delete(app);
        throw error;
      }),
    );
  }
  return modules.get(app);
}

function context(host, app, container) {
  const listeners = new Set();
  const controller = new AbortController();
  const ctx = {
    id: app.sourceId ?? app.id,
    element: app.preview?.element ?? host.localName,
    signal: controller.signal,
    get hass() {
      return host.hass;
    },
    get config() {
      return host.previewConfig ?? host.config;
    },
    get narrow() {
      return host.narrow;
    },
    get route() {
      return host.route;
    },
    asset: (name) => asset(app, name),
    subscribe(fn, callback) {
      if (typeof fn === "string") {
        const entity = fn;
        let last = Symbol();
        fn = () => {
          const state = host.hass.states[entity];
          if (state !== last) callback((last = state));
        };
        fn();
      }
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  return {
    ctx,
    container,
    setRevision(next) {
      app = next;
    },
    update() {
      for (const fn of listeners) fn();
    },
    dispose() {
      controller.abort();
      listeners.clear();
      try {
        this.cleanup?.();
      } catch (error) {
        console.error(error);
      }
      container.remove();
    },
  };
}

class AppElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
  }
  setConfig(value) {
    this.config = value;
    this.sync();
  }
  set panel(value) {
    this.setConfig(value?.config);
  }
  set hass(value) {
    this._hass = value;
    this.sync();
  }
  get hass() {
    return this._hass;
  }
  set narrow(value) {
    this._narrow = value;
    this.current?.update();
  }
  get narrow() {
    return this._narrow;
  }
  set route(value) {
    this._route = value;
    this.current?.update();
  }
  get route() {
    return this._route;
  }
  connectedCallback() {
    // HA can populate a panel before our authenticated module has finished loading.
    // Replay own properties through the prototype setters after custom element upgrade.
    for (const key of ["panel", "hass", "narrow", "route"]) {
      if (Object.hasOwn(this, key)) {
        const value = this[key];
        delete this[key];
        this[key] = value;
      }
    }
    live.add(this);
    this.sync();
  }
  disconnectedCallback() {
    live.delete(this);
    this.target = undefined;
    this.current?.dispose();
    this.current = undefined;
  }
  sync() {
    if (!this.isConnected || !this.hass || !this.config) return;
    const panel = this.localName === "app-host-panel";
    let app = panel
      ? catalog.get(this.config.appId)
      : [...catalog.values()].find((a) =>
          a.cards.some((c) => c.element === this.localName),
        );
    const selected = new URLSearchParams(location.search).get("app-preview");
    const override = selected && catalog.get("@" + selected);
    if (app && override?.sourceId === app.id) app = override;
    if (!app || (panel && !app.panel)) {
      this.current?.dispose();
      this.current = this.target = undefined;
      this.shadowRoot.textContent = "App unavailable";
      return;
    }
    if (this.target === app) {
      this.current?.update();
      return;
    }
    this.target = app;
    this.start(app);
  }
  async start(app) {
    let next;
    try {
      if (
        app.preview &&
        this.localName === "app-host-panel" &&
        this.config.appId === app.id
      ) {
        const { dashboard, element, config } = app.preview;
        let value = config ?? { appId: app.sourceId };
        if (dashboard) {
          const source = await this.hass.callWS({
            type: "lovelace/config",
            url_path: dashboard,
          });
          value = source.views
            .flatMap((v) => v.cards ?? [])
            .find((c) => c.type === "custom:" + element);
          if (!value) throw Error(`No ${element} card on ${dashboard}`);
        }
        if (this.target !== app) return;
        this.previewConfig = value;
      } else this.previewConfig = undefined;
      const mod = await bundle(app);
      if (this.target !== app) return;
      if (
        app.preview &&
        mod.appHostRefresh &&
        this.current?.refresh === mod.appHostRefresh
      ) {
        this.current.setRevision(app);
        mod.appHostRefresh();
        this.current.update();
        this.toolbar(app);
        return;
      }
      const mount = mod.mount ?? mod.default;
      if (typeof mount !== "function")
        throw Error("Bundle must export mount(container, context)");
      const container = document.createElement("div");
      next = context(this, app, container);
      next.refresh = app.preview && mod.appHostRefresh;
      container.hidden = true;
      this.shadowRoot.append(container);
      next.cleanup = await mount(container, next.ctx);
      if (this.target !== app) {
        next.dispose();
        return;
      }
      this.current?.dispose();
      this.current = next;
      container.hidden = false;
      this.shadowRoot.replaceChildren(container);
      next.update();
      this.toolbar(app);
    } catch (error) {
      next?.dispose();
      console.error(`App Host: ${app.id}`, error);
      if (!this.current && this.target === app)
        this.shadowRoot.textContent = "App failed to load";
      if (this.target === app) this.toolbar(app, String(error));
    }
  }
  toolbar(app, error = app.error) {
    this.bar?.remove();
    if (!app.preview) return;
    const bar = (this.bar = document.createElement("div"));
    bar.style.cssText =
      "position:fixed;right:12px;bottom:14px;z-index:9999;background:#172132;color:white;padding:10px;border-radius:10px;font:13px system-ui;max-width:85vw";
    bar.textContent = `Dev · ${app.sourceId} · ${app.revision.slice(0, 7)} `;
    const button = document.createElement("button");
    button.textContent = "Remount";
    button.onclick = () => {
      if (this.current) this.current.refresh = null;
      this.start(app);
    };
    bar.append(button);
    if (error) {
      const pre = document.createElement("pre");
      pre.style.cssText =
        "white-space:pre-wrap;overflow:auto;max-height:40vh;color:#ffaaaa";
      pre.textContent = error;
      bar.append(pre);
    }
    this.shadowRoot.append(bar);
  }
}

async function refresh() {
  const apps = await (await get("apps")).json();
  for (const id of graphs.keys())
    if (!apps.some((a) => a.id === id && a.entryModule)) dropGraph(id);
  for (const [id, old] of catalog) {
    if (!apps.some((a) => a.id === id && a.revision === old.revision)) {
      modules.delete(old);
      catalog.delete(id);
    }
  }
  for (let i = picker.length - 1; i >= 0; i--) {
    if (owned.has(picker[i].type)) picker.splice(i, 1);
  }
  const eager = [];
  for (const app of apps) {
    if (app.preview && catalog.has(app.id)) {
      const previous = catalog.get(app.id);
      if (previous.error !== app.error) {
        previous.error = app.error;
        for (const el of live) if (el.target === previous) el.toolbar(previous);
      }
    }
    if (!catalog.has(app.id)) catalog.set(app.id, app);
    if (app.module && !legacy.has(app.id)) {
      eager.push(bundle(catalog.get(app.id)).then(() => legacy.add(app.id)));
    }
    for (const card of app.cards) {
      if (!customElements.get(card.element)) {
        owned.add(card.element);
        customElements.define(card.element, class extends AppElement {});
      }
      if (owned.has(card.element)) {
        picker.push({
          type: card.element,
          name: card.name ?? app.name,
          description: card.description,
        });
      }
    }
  }
  for (const el of live) el.sync();
  for (const result of await Promise.allSettled(eager)) {
    if (result.status === "rejected") console.error(result.reason);
  }
}

let pending = Promise.resolve();
function reload() {
  return (pending = pending.then(refresh).catch(console.error));
}
customElements.define("app-host-panel", AppElement);
for (const event of ["location-changed", "popstate"])
  window.addEventListener(event, () => {
    for (const el of live) el.sync();
  });
home.hass.connection.addEventListener("ready", reload);
await home.hass.connection.subscribeEvents(reload, "app_host_changed");
await reload();
