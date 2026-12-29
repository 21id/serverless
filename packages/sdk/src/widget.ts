/**
 * The page of a widget on the 21ID main screen. It runs in a closed frame: no requests, storage or
 * cookies. Data comes from your server through 21ID, and only when it was asked for.
 */

type Listener<T> = (data: T, at: string) => void;

export interface Widget<T> {
  readonly size: "small" | "wide" | "large";
  readonly theme: "light" | "dark";
  readonly lang: string;
  /** Marketplace preview: the data is the `demo` of your 21id.json and nobody is signed in. */
  readonly demo: boolean;
  /** Called with the last data at once if there is any, then on every update. */
  onData(listener: Listener<T>): void;
  /** A code such as `widget_backend_failed`. Keep showing the old data. */
  onError(listener: (code: string) => void): void;
  /** Size, theme or language changed. */
  onChange(listener: () => void): void;
  /** Asks for new data; 21ID answers at most once a minute. */
  refresh(): void;
  /** Opens your app in 21ID, on a click. */
  open(path?: string): void;
}

export function connectWidget<T = unknown>(): Promise<Widget<T>> {
  const parent = window.parent;
  return new Promise((resolve) => {
    const listen = (event: MessageEvent) => {
      const port = event.ports[0];
      if (event.source !== parent || event.data?.type !== "21id:widget-port" || !port) return;
      window.removeEventListener("message", listen);
      start(port, resolve);
    };
    window.addEventListener("message", listen);
    parent.postMessage({ type: "21id:widget-ready" }, "*");
  });
}

/**
 * Gives the page the portal's theme. Safari gives a closed frame the system's theme instead.
 * The author decides first: with a color-scheme meta, or with any CSS, because this layer comes before it.
 */
function themes() {
  if (document.querySelector('meta[name="color-scheme" i]:not([data-21id])')) return () => {};
  const style = document.createElement("style");
  document.head.prepend(style);
  return (theme: string) => {
    style.textContent = `@layer id21{html{color-scheme:${theme}}}`;
  };
}

function start<T>(port: MessagePort, ready: (widget: Widget<T>) => void) {
  const onData: Listener<T>[] = [];
  const onError: ((code: string) => void)[] = [];
  const onChange: (() => void)[] = [];
  let last: { data: T; at: string } | undefined;
  let connected = false;
  const paint = themes();
  const widget = {
    size: "small" as Widget<T>["size"],
    theme: "light" as Widget<T>["theme"],
    lang: "en",
    demo: false,
    onData(listener: Listener<T>) {
      onData.push(listener);
      if (last) listener(last.data, last.at);
    },
    onError: (listener: (code: string) => void) => void onError.push(listener),
    onChange: (listener: () => void) => void onChange.push(listener),
    refresh: () => port.postMessage({ type: "21id:widget-refresh" }),
    open: (path?: string) => port.postMessage({ type: "21id:widget-open", ...(path !== undefined && { path }) }),
  };
  port.onmessage = ({ data: message }) => {
    if (message?.type === "21id:widget-init") {
      const { size, theme, lang, demo } = message;
      Object.assign(widget, { size, theme, lang, demo });
      paint(theme);
      if (connected) for (const listener of onChange) listener();
      connected = true;
      ready(widget);
    } else if (message?.type === "21id:widget-data") {
      last = { data: message.data, at: message.at };
      for (const listener of onData) listener(last.data, last.at);
    } else if (message?.type === "21id:widget-error") {
      for (const listener of onError) listener(message.code);
    }
  };
}
