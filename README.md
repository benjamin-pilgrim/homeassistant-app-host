# Home Assistant App Host

Build sidebar panels and Lovelace cards with JavaScript or React. App Host serves your code and declared assets through authenticated Home Assistant endpoints, so you can keep them outside `/config/www`.

Start with [a plain JavaScript panel and card](examples/room) or [a React light control](examples/react). Home Assistant runs the integration; Node.js and Vite run on your development machine.

## Install

Requires Home Assistant **2026.12.0 or newer** and **storage-mode Lovelace resources**.

1. In HACS, open **Custom repositories**, add `https://github.com/benjamin-pilgrim/homeassistant-app-host` as an **Integration**, then download **App Host**. For manual installation, copy `custom_components/app_host` from the [latest release](https://github.com/benjamin-pilgrim/homeassistant-app-host/releases/latest) into `/config/custom_components/`.
2. Restart Home Assistant.
3. Open **Settings → Devices & services → Add integration** and select **App Host**.
4. Reload any open Home Assistant tabs to load the frontend runtime.

## Run your first panel

Copy the two files in [examples/room](examples/room) into your Home Assistant configuration directory:

```text
/config/apps/room/
├── app.json
└── index.js
```

Within about six seconds, **Room** should appear in the sidebar at `/app-room`. It displays the state of `sun.sun`. The same application also registers a dashboard card. Add a **Manual** card with:

```yaml
type: custom:app-room-card
entity: sun.sun
```

Edit `index.js` and save it to see the mounted app reload. App Host checks for stable file changes every three seconds. To rescan immediately, run the `app_host.reload` action in **Developer tools → Actions**.

## Write an app

The directory name is the app ID. If you specify `id` in `app.json`, it must match. Use a unique sidebar path and custom element name. You can omit either `panel` or `cards` if you only need one.

```json
{
  "name": "Room",
  "panel": { "path": "app-room", "icon": "mdi:home" },
  "cards": [{ "element": "app-room-card", "name": "Room state" }]
}
```

The default entry point is `index.js`. Export a `mount` function that renders into the supplied container and returns a cleanup function:

```js
export function mount(container, context) {
  const render = () => {
    const { hass, config } = context;
    const entity = hass.states[config.entity ?? "sun.sun"];
    container.textContent = entity
      ? hass.formatEntityState(entity)
      : "Entity unavailable";
  };
  render();
  return context.subscribe(render);
}
```

`context.hass` is the current Home Assistant frontend object. `context.config` contains the card or panel configuration. Use `context.signal` to cancel work when the app unmounts.

Production entry points must be self-contained ES modules. Bundle dependencies and inline styles before copying files. To load a separate asset, declare an alias in `app.json`, for example `"assets": { "logo": "images/logo.svg" }`, then call `await context.asset("logo")` to get an authenticated `Response`.

For an existing self-registering card, place its standalone JavaScript file in `/config/apps/cards/`. Reload the browser after changing it: browsers cannot redefine an already registered custom element.

## Develop with React Fast Refresh

Use Node.js 22.12+ and a React/Vite project. Install the SDK and CLI from the matching [release](https://github.com/benjamin-pilgrim/homeassistant-app-host/releases):

```sh
npm install -D https://github.com/benjamin-pilgrim/homeassistant-app-host/releases/download/v0.4.0/ha-app-host-react-0.4.0.tgz
```

The CLI loads your project's Vite configuration. See [the example Vite config](examples/react/vite.config.js) for how to emit `app.json` and `index.js` together. Adapt its source paths to your project. The CLI accepts either an `<id>/app.json` output directory or a top-level `app.json` with an explicit `id`.

Set your Home Assistant origin and start the watcher:

```sh
export HA_URL=https://ha.example.org
npx app-host dev
```

Open the sign-in link on the computer running the CLI, authenticate as an administrator, then open the printed preview URL. For unattended use, supply `HA_TOKEN` through your environment. Use HTTPS except for local loopback development.

| Command | Effect |
| --- | --- |
| `npx app-host dev` | Create a temporary development panel, even for an uninstalled app. |
| `npx app-host dev --in-place` | Print a preview URL for an installed app. Set `appHost.path` in `package.json` to its dashboard path first. |
| `npx app-host list` | List visible apps and revisions. |
| `npx app-host deploy` | Build and publish production code for the app's users. |

After the initial build, the CLI uploads changed modules over HTTPS. The browser requests missing or changed modules over Home Assistant's authenticated WebSocket. Compatible React edits preserve component state. Changing hook order can reset it. Preview imports must be acyclic.

Press **Ctrl+C** to remove the preview. If the watcher disconnects, the preview expires after about 90 seconds. Other administrators may see the sidebar entry, but only the administrator who started the preview can fetch its code.

Deployment publishes entry bundles. Provision private assets and changes to an installed manifest directly in `/config/apps/<id>/` before deploying. A stale revision is rejected rather than overwriting another deployment.

## Access and trust

**Only install code you trust.** Apps run inside the Home Assistant frontend with the signed-in user's permissions. A preview isolates code changes from production, but service calls still affect real devices.

By default, signed-in users can fetch installed apps and their declared assets. Set `"admin_only": true` in the manifest to restrict an app to administrators. Keep credentials and other secrets out of frontend bundles and assets.
