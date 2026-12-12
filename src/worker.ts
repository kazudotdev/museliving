// Cloudflare Workers entry. Bindings: DB (D1), ADMIN_TOKEN (secret), BASE_URL (var).
import { createApp } from "./core.ts";
import { Store } from "./store.ts";
import { d1Executor, type D1Like } from "./store-d1.ts";

interface Env {
  DB: D1Like;
  ADMIN_TOKEN: string;
  BASE_URL: string;
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    const app = createApp(new Store(d1Executor(env.DB)), {
      adminToken: env.ADMIN_TOKEN,
      baseUrl: env.BASE_URL,
    });
    return app(req);
  },
};
