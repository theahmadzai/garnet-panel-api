import bcrypt from "bcryptjs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { jwtVerify, SignJWT } from "jose";
import { config } from "./config.js";
import { pool } from "./db.js";
import { ApiError } from "./k8s.js";

const SECRET = new TextEncoder().encode(config.sessionSecret);
const COOKIE = "session";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface User {
  id: number;
  email: string;
  isAdmin: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    user: User;
  }
}

async function issueSession(reply: FastifyReply, user: User): Promise<void> {
  const jwt = await new SignJWT({ email: user.email, isAdmin: user.isAdmin })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(user.id))
    .setExpirationTime("7d")
    .sign(SECRET);
  reply.setCookie(COOKIE, jwt, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    maxAge: 7 * 24 * 3600,
  });
}

export async function requireUser(req: FastifyRequest): Promise<void> {
  const jwt = req.cookies[COOKIE];
  if (!jwt) throw new ApiError(401, "not logged in");
  try {
    const { payload } = await jwtVerify(jwt, SECRET);
    req.user = {
      id: Number(payload.sub),
      email: String(payload.email),
      isAdmin: Boolean(payload.isAdmin),
    };
  } catch {
    throw new ApiError(401, "session expired, log in again");
  }
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/auth/register", async (req, reply) => {
    const { email, password } = (req.body ?? {}) as Record<string, string>;
    if (!EMAIL_RE.test(email ?? "")) throw new ApiError(400, "invalid email");
    if (!password || password.length < 8) {
      throw new ApiError(400, "password must be at least 8 characters");
    }
    const hash = await bcrypt.hash(password, 10);
    // First user becomes admin.
    const { rows } = await pool.query(
      `INSERT INTO users (email, password_hash, is_admin)
       VALUES ($1, $2, (SELECT count(*) = 0 FROM users))
       ON CONFLICT (email) DO NOTHING
       RETURNING id, email, is_admin`,
      [email.toLowerCase(), hash]);
    if (!rows.length) throw new ApiError(409, "email already registered");
    const user: User = { id: rows[0].id, email: rows[0].email,
                         isAdmin: rows[0].is_admin };
    await issueSession(reply, user);
    return { user };
  });

  app.post("/api/auth/login", async (req, reply) => {
    const { email, password } = (req.body ?? {}) as Record<string, string>;
    const { rows } = await pool.query(
      "SELECT id, email, password_hash, is_admin FROM users WHERE email = $1",
      [(email ?? "").toLowerCase()]);
    if (!rows.length
        || !(await bcrypt.compare(password ?? "", rows[0].password_hash))) {
      throw new ApiError(401, "wrong email or password");
    }
    const user: User = { id: rows[0].id, email: rows[0].email,
                         isAdmin: rows[0].is_admin };
    await issueSession(reply, user);
    return { user };
  });

  app.post("/api/auth/logout", async (_req, reply) => {
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/me", { preHandler: requireUser }, async (req) => {
    return { user: req.user };
  });
}
