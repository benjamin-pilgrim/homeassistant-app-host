import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentType,
} from "react";
import { createRoot } from "react-dom/client";

export interface Entity {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed: string;
  last_updated: string;
}
export interface Hass {
  states: Record<string, Entity | undefined>;
  areas: Record<string, { area_id: string; name: string }>;
  devices: Record<
    string,
    { id: string; name: string | null; area_id: string | null }
  >;
  user: { id: string; name: string; is_admin: boolean };
  themes: { darkMode: boolean };
  locale: { language: string };
  callService(
    domain: string,
    service: string,
    data?: object,
    target?: object,
  ): Promise<unknown>;
  callWS<T>(message: object): Promise<T>;
  callApi<T>(method: string, path: string, data?: object): Promise<T>;
  fetchWithAuth(path: string, init?: RequestInit): Promise<Response>;
  formatEntityState(entity: Entity): string;
}
export interface AppContext {
  readonly id: string;
  readonly element: string;
  readonly signal: AbortSignal;
  readonly hass: Hass;
  readonly config: Record<string, unknown>;
  readonly narrow?: boolean;
  readonly route?: { path: string; prefix: string };
  asset(name: string): Promise<Response>;
  subscribe(fn: () => void): () => void;
  subscribe(
    entity: string,
    fn: (value: Entity | undefined) => void,
  ): () => void;
}
const Context = createContext<AppContext | null>(null);

export function defineApp(App: ComponentType) {
  return (container: HTMLElement, ctx: AppContext) => {
    const root = createRoot(container);
    root.render(
      <Context.Provider value={ctx}>
        <App />
      </Context.Provider>,
    );
    return () => root.unmount();
  };
}

export function useApp() {
  const ctx = useContext(Context);
  if (!ctx) throw Error("Mount the application with defineApp()");
  return ctx;
}
function useSelect<T>(select: (ctx: AppContext) => T) {
  const ctx = useApp();
  return useSyncExternalStore(ctx.subscribe, () => select(ctx));
}
export const useHass = <T extends Hass = Hass>() =>
  useSelect((ctx) => ctx.hass as T);
export const useEntity = (id: string) =>
  useSelect((ctx) => ctx.hass.states[id]);
export function useEntities(ids: readonly string[]) {
  const key = JSON.stringify(ids);
  const select = useMemo(() => {
    const names: string[] = JSON.parse(key);
    let last: (Entity | undefined)[] | undefined;
    return ({ hass }: AppContext) => {
      if (!last || names.some((name, i) => last![i] !== hass.states[name])) {
        last = names.map((name) => hass.states[name]);
      }
      return last;
    };
  }, [key]);
  return useSelect(select);
}
export const useAreas = () => useSelect((ctx) => ctx.hass.areas);
export const useDevices = () => useSelect((ctx) => ctx.hass.devices);
export const useRoute = () => useSelect((ctx) => ctx.route);
export function useAsset(name: string, mime: string) {
  const ctx = useApp();
  const [result, setResult] = useState<{ url?: string; error?: unknown }>({});
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    setResult({});
    ctx
      .asset(name)
      .then((r) => r.arrayBuffer())
      .then((bytes) => {
        if (!active) return;
        url = URL.createObjectURL(new Blob([bytes], { type: mime }));
        setResult({ url });
      })
      .catch((error) => {
        if (active) setResult({ error });
      });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [ctx, name, mime]);
  return result;
}
export const useConfig = <T = AppContext["config"],>() =>
  useSelect((ctx) => ctx.config as T);
export const useUser = () => useSelect((ctx) => ctx.hass.user);
export const useTheme = () => useSelect((ctx) => ctx.hass.themes);
export const useLocale = () => useSelect((ctx) => ctx.hass.locale);
export const useNarrow = () => useSelect((ctx) => ctx.narrow);
export function useService(domain: string, service: string) {
  const ctx = useApp();
  return useCallback(
    (data?: object, target?: object) =>
      ctx.hass.callService(domain, service, data, target),
    [ctx, domain, service],
  );
}
