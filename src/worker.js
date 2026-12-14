// Cloudflare Workers entry: /api/* goes to the Notion API handler, everything else is the dashboard page.
import { onRequest } from "./api.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      const route = url.pathname.slice(5).split("/").filter(Boolean);
      return onRequest({ request, env, params: { route }, waitUntil: ctx && ctx.waitUntil ? ctx.waitUntil.bind(ctx) : null });
    }
    return env.ASSETS.fetch(request);
  },
};
