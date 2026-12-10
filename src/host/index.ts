/** Starts the whole app behind a local address. Electron opens a window on it; `node dist/server.js` serves it to a browser. */
import { App, type AppOptions } from "./app";
import { Server, type ServerOptions } from "./server";
import { registerServices } from "./services";

export { App } from "./app";
export type { AppOptions, Platform, Service } from "./app";

export interface HostOptions extends AppOptions, ServerOptions {
  /** A project folder to open straight away instead of the last one. */
  open?: string;
  /** Start on the home screen even if a project was open last time. */
  fresh?: boolean;
  /** False when `open` did not come from the person at the keyboard (a file manager, another program): ask first. */
  trustOpen?: boolean;
}

export interface Host {
  app: App;
  /** Address of the window, token included. */
  url: string;
  origin: string;
  port: number;
  stop(): Promise<void>;
}

export async function startHost(opts: HostOptions): Promise<Host> {
  const app = new App(opts);
  registerServices(app);
  const server = new Server(app, opts);
  const port = await server.listen();
  // The last project comes back in the background: the window does not wait for it.
  if (!opts.fresh || opts.open) void app.restore(opts.open, opts.trustOpen !== false).catch((err: Error) => app.log(`restore failed: ${err.message}`));
  let stopping: Promise<void> | undefined;
  return {
    app,
    url: server.url,
    origin: server.origin,
    port,
    stop: () => (stopping ??= Promise.all([server.close(), app.dispose()]).then(() => undefined)),
  };
}
