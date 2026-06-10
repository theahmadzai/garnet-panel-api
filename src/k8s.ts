// Thin Kubernetes REST client. In-cluster it uses the mounted
// ServiceAccount; for local dev run `kubectl proxy` and set
// K8S_API=http://127.0.0.1:8001 (plain http, no token needed).
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

const SA_DIR = process.env.SA_DIR
  ?? "/var/run/secrets/kubernetes.io/serviceaccount";
const API = process.env.K8S_API
  ?? `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`;
const CA = existsSync(`${SA_DIR}/ca.crt`)
  ? readFileSync(`${SA_DIR}/ca.crt`)
  : undefined;

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function token(): string | undefined {
  // Projected tokens rotate; read per call.
  try {
    return readFileSync(`${SA_DIR}/token`, "utf8");
  } catch {
    return undefined;
  }
}

function request(method: string, path: string, body?: unknown,
                 ctype = "application/json"):
    Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(API + path);
    const mod = url.protocol === "http:" ? http : https;
    const tok = token();
    const req = mod.request(url, {
      method,
      ca: CA,
      headers: {
        ...(tok ? { authorization: `Bearer ${tok}` } : {}),
        "content-type": ctype,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode ?? 500,
        text: Buffer.concat(chunks).toString(),
      }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

export async function k8s(method: string, path: string, body?: unknown,
                          ctype = "application/json"):
    Promise<{ status: number; data: any }> {
  const res = await request(method, path, body, ctype);
  let data: any = {};
  try {
    data = res.text ? JSON.parse(res.text) : {};
  } catch {
    data = { message: res.text };
  }
  return { status: res.status, data };
}

export async function k8sOk(method: string, path: string, body?: unknown,
                            ctype = "application/json"): Promise<any> {
  const { status, data } = await k8s(method, path, body, ctype);
  if (status >= 400) {
    throw new ApiError(status,
      data?.message ?? `kubernetes error ${status}`);
  }
  return data;
}

export async function k8sText(path: string): Promise<string> {
  const res = await request("GET", path);
  return res.text;
}
