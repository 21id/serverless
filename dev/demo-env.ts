// What the servers of the local demo are told: localhost addresses and the demo's own secrets only.

export interface State {
  run: string;
  mode: "docker" | "process";
  ports: Record<"portal" | "apps" | "runner" | "id" | "docs" | "site", number>;
  secrets: Record<"runtime" | "runner" | "internal" | "key" | "otp" | "launch" | "mini" | "widget", string>;
  mongo: string;
  redis: string;
  site?: string;
  pids: number[];
  apps: string[];
  stats?: boolean;
  ready?: boolean;
}

export const urls = (state: State) => ({
  portal: `http://localhost:${state.ports.portal}`,
  hello: `http://hello.localhost:${state.ports.apps}`,
  site: `http://localhost:${state.ports.site}`,
  docs: `http://127.0.0.1:${state.ports.docs}`,
  deploy: `http://127.0.0.1:${state.ports.apps}`,
  id: `http://127.0.0.1:${state.ports.id}`,
});

export function hostEnv(state: State, from: string) {
  return {
    NODE_ENV: "development",
    SECRETS_KEY: state.secrets.key,
    MINI_RUNTIME_TOKEN: state.secrets.runtime,
    HOST_INTERNAL_TOKEN: state.secrets.internal,
    RUNNER_TOKEN: state.secrets.runner,
    RUNNER_URL: `http://${from}:${state.ports.runner}`,
    WEB_APP_URL: `http://${from}:${state.ports.portal}`,
    DEMO_PORTAL: urls(state).portal,
    DEMO_DOCS_ORIGIN: urls(state).docs,
    DOCS_ORIGIN: urls(state).docs,
  };
}

export function webEnv(state: State) {
  return {
    DEMO_PORTAL_PORT: String(state.ports.portal),
    DEMO_APPS_PORT: String(state.ports.apps),
    MONGO_URI: state.mongo,
    MONGO_DB: "demo",
    REDIS_URL: state.redis,
    MINI_KEY: state.secrets.mini,
    WIDGET_KEY: state.secrets.widget,
    OTP_KEY: state.secrets.otp,
    BOT_USERNAME: "demo_bot",
    HYDRA_ADMIN: urls(state).id,
    // Portal sign-in starts at the fake Hydra, which sends the browser to the e-mail step.
    HYDRA_PUBLIC: urls(state).id,
    HYDRA_INTERNAL: urls(state).id,
    PORTAL_ORIGIN: urls(state).portal,
    S3_ENDPOINT: "http://127.0.0.1:9",
    S3_REGION: "demo",
    S3_BUCKET: "demo",
    S21API_LOGIN: "demo",
    S21API_PASSWORD: "demo",
    GLOBAL_ADMIN_IDS: "21de00000000000000000003",
    MINI_RUNTIME_TOKEN: state.secrets.runtime,
    HOST_INTERNAL_TOKEN: state.secrets.internal,
    MINI_LAUNCH_PRIVATE_KEY: state.secrets.launch,
    MINI_HOSTING_DOMAIN: "localhost",
    MINI_HOST_URL: urls(state).deploy,
    MINI_PUBLIC_ORIGIN: urls(state).site,
    // The docs studio calls /api/v1 from the browser; web-app allows exactly this origin.
    DOCS_ORIGIN: urls(state).docs,
    PYTHONDONTWRITEBYTECODE: "1",
  };
}
