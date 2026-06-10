export const config = {
  port: Number(process.env.PORT ?? 8080),
  databaseUrl: process.env.DATABASE_URL
    ?? "postgres://panel:panel@localhost:5432/panel",
  sessionSecret: process.env.SESSION_SECRET ?? "dev-secret-change-me",
  registry: process.env.REGISTRY ?? "10.0.0.203:30500",
  buildsNs: process.env.BUILDS_NS ?? "builds",
  buildkitImage: process.env.BUILDKIT_IMAGE ?? "moby/buildkit:rootless",
  pollIntervalSec: Number(process.env.POLL_INTERVAL ?? 120),
  watchIntervalSec: Number(process.env.WATCH_INTERVAL ?? 10),
};

export const TENANT_LABEL = "garnet.network/tenant";
export const MANAGED_LABEL = "garnet.network/managed";
export const TENANT_NS_LABEL = "garnet.network/tenant-ns";
export const SOURCE_ANN = "garnet.network/source";
export const SHA_ANN = "garnet.network/sha";
export const SPEC_ANN = "garnet.network/app-spec";
export const DEPLOYED_ANN = "garnet.network/deployed";
export const QUOTA_NAME = "tenant-quota";

export const NS_QUOTA: Record<string, string> = {
  "requests.cpu": "4",
  "limits.cpu": "4",
  "requests.memory": "8Gi",
  "limits.memory": "8Gi",
  "requests.storage": "40Gi",
};

export const CPU_SIZES = ["250m", "500m", "1", "2"];
export const MEM_SIZES = ["256Mi", "512Mi", "1Gi", "2Gi", "4Gi"];
export const DISK_SIZES = ["", "5Gi", "10Gi", "20Gi"];

export const NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;
export const IMAGE_RE = /^[A-Za-z0-9._/:@-]+$/;
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const REPO_RE = /^https?:\/\/[\w.-]+(:\d+)?\/[\w.~/-]+$/;
export const BRANCH_RE = /^[\w./-]{1,100}$/;
export const PATH_RE = /^[\w./-]{1,200}$/;
export const SHA_RE = /^[0-9a-f]{40}$/;
