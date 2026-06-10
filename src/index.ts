import fastifyCookie from "@fastify/cookie";
import Fastify from "fastify";
import { authRoutes, requireUser } from "./auth.js";
import { startBackground } from "./background.js";
import {
  buildLogs, createApp, createTenantNamespace, deleteApp, listApps,
  listTenantNamespaces, quotaStatus, rebuildApp, requireTenant,
} from "./cluster.js";
import { config, NAME_RE } from "./config.js";
import { audit, initDb, pool } from "./db.js";
import { ApiError } from "./k8s.js";

const app = Fastify({ logger: true });
await app.register(fastifyCookie);

app.setErrorHandler((err: unknown, _req, reply) => {
  if (err instanceof ApiError) {
    return reply.status(err.status).send({ error: err.message });
  }
  app.log.error(err);
  const message = err instanceof Error ? err.message : "internal error";
  return reply.status(500).send({ error: message });
});

app.get("/healthz", async () => ({ ok: true }));

await app.register(authRoutes);

// Namespace ownership: Postgres maps namespaces to users; Kubernetes
// remains the source of truth for what exists and runs.
async function requireOwned(userId: number, isAdmin: boolean,
                            ns: string): Promise<void> {
  await requireTenant(ns);
  if (isAdmin) return;
  const { rows } = await pool.query(
    "SELECT 1 FROM namespaces WHERE name = $1 AND owner_id = $2",
    [ns, userId]);
  if (!rows.length) throw new ApiError(403, "not your namespace");
}

app.register(async (api) => {
  api.addHook("preHandler", requireUser);

  api.get("/api/namespaces", async (req) => {
    const live = await listTenantNamespaces();
    if (req.user.isAdmin) return { namespaces: live };
    const { rows } = await pool.query(
      "SELECT name FROM namespaces WHERE owner_id = $1", [req.user.id]);
    const owned = new Set(rows.map((r) => r.name));
    return { namespaces: live.filter((ns) => owned.has(ns)) };
  });

  api.post("/api/namespaces", async (req, reply) => {
    const name = String((req.body as any)?.name ?? "");
    if (!NAME_RE.test(name)) {
      throw new ApiError(400,
        "namespace must be lowercase alphanumeric/dashes, max 31 chars");
    }
    await createTenantNamespace(name);
    await pool.query(
      `INSERT INTO namespaces (name, owner_id) VALUES ($1, $2)
       ON CONFLICT (name) DO NOTHING`,
      [name, req.user.id]);
    await audit(req.user.id, "namespace.create", name);
    return reply.status(201).send({ ok: true });
  });

  api.get<{ Params: { ns: string } }>(
    "/api/namespaces/:ns/apps", async (req) => {
      const { ns } = req.params;
      await requireOwned(req.user.id, req.user.isAdmin, ns);
      const [apps, quota] = await Promise.all([
        listApps(ns), quotaStatus(ns)]);
      return { apps, quota };
    });

  api.post<{ Params: { ns: string } }>(
    "/api/namespaces/:ns/apps", async (req, reply) => {
      const { ns } = req.params;
      await requireOwned(req.user.id, req.user.isAdmin, ns);
      const result = await createApp(ns, req.body);
      await audit(req.user.id, "app.create",
        `${ns}/${(req.body as any)?.name}`);
      return reply.status(201).send(result);
    });

  api.delete<{ Params: { ns: string; name: string } }>(
    "/api/namespaces/:ns/apps/:name", async (req) => {
      const { ns, name } = req.params;
      await requireOwned(req.user.id, req.user.isAdmin, ns);
      await deleteApp(ns, name);
      await audit(req.user.id, "app.delete", `${ns}/${name}`);
      return { ok: true };
    });

  api.get<{ Params: { ns: string; name: string } }>(
    "/api/namespaces/:ns/apps/:name/logs", async (req, reply) => {
      const { ns, name } = req.params;
      await requireOwned(req.user.id, req.user.isAdmin, ns);
      reply.type("text/plain; charset=utf-8");
      return buildLogs(ns, name);
    });

  api.post<{ Params: { ns: string; name: string } }>(
    "/api/namespaces/:ns/apps/:name/rebuild", async (req, reply) => {
      const { ns, name } = req.params;
      await requireOwned(req.user.id, req.user.isAdmin, ns);
      const sha = await rebuildApp(ns, name);
      await audit(req.user.id, "app.rebuild", `${ns}/${name}@${sha}`);
      return reply.status(201).send({ ok: true, sha: sha.slice(0, 12) });
    });
});

await initDb();
startBackground();
await app.listen({ host: "0.0.0.0", port: config.port });
