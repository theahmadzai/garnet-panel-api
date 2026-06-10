// Tenant namespace + app lifecycle. Kubernetes is the source of truth for
// runtime state; quota enforcement is the per-namespace ResourceQuota --
// the pre-checks here only produce friendly errors.
import {
  BRANCH_RE, config, CPU_SIZES, DEPLOYED_ANN, DISK_SIZES, ENV_NAME_RE,
  IMAGE_RE, MANAGED_LABEL, MEM_SIZES, NAME_RE, NS_QUOTA, PATH_RE,
  QUOTA_NAME, REPO_RE, SHA_ANN, SOURCE_ANN, SPEC_ANN, TENANT_LABEL,
  TENANT_NS_LABEL,
} from "./config.js";
import { gitHeadSha, gitUrl } from "./git.js";
import { ApiError, k8s, k8sOk, k8sText } from "./k8s.js";

export interface Source {
  repo: string;
  branch: string;
  dockerfile: string;
}

export interface AppSpec {
  ns: string;
  name: string;
  image: string;
  port: number | null;
  cpu: string;
  memory: string;
  disk: string;
  env: Array<Record<string, unknown>>;
  source?: Source;
  sha?: string;
}

const sel = (s: string) => `?labelSelector=${encodeURIComponent(s)}`;

export function cpuMillis(v?: string): number {
  if (!v) return 0;
  return v.endsWith("m") ? parseInt(v, 10) : Math.round(parseFloat(v) * 1000);
}

const MEM_UNITS: Array<[string, number]> = [
  ["Ki", 1024], ["Mi", 1024 ** 2], ["Gi", 1024 ** 3], ["Ti", 1024 ** 4],
];

export function memBytes(v?: string): number {
  if (!v) return 0;
  for (const [unit, factor] of MEM_UNITS) {
    if (v.endsWith(unit)) {
      return Math.round(parseFloat(v.slice(0, -unit.length)) * factor);
    }
  }
  return Math.round(parseFloat(v));
}

// ------------------------------------------------------------ namespaces

export async function requireTenant(ns: string): Promise<void> {
  if (!NAME_RE.test(ns)) throw new ApiError(400, "bad namespace name");
  const { status, data } = await k8s("GET", `/api/v1/namespaces/${ns}`);
  if (status === 404) throw new ApiError(404, "namespace not found");
  if (data?.metadata?.labels?.[TENANT_LABEL] !== "true") {
    throw new ApiError(403, "not a tenant namespace");
  }
}

export async function listTenantNamespaces(): Promise<string[]> {
  const data = await k8sOk("GET",
    `/api/v1/namespaces${sel(`${TENANT_LABEL}=true`)}`);
  return (data.items ?? [])
    .map((i: any) => i.metadata.name as string)
    .sort();
}

export async function createTenantNamespace(name: string): Promise<void> {
  if (!NAME_RE.test(name)) {
    throw new ApiError(400,
      "namespace must be lowercase alphanumeric/dashes, max 31 chars");
  }
  const { status, data } = await k8s("POST", "/api/v1/namespaces", {
    apiVersion: "v1", kind: "Namespace",
    metadata: { name, labels: { [TENANT_LABEL]: "true" } },
  });
  if (status === 409) throw new ApiError(409, "namespace already exists");
  if (status >= 400) {
    throw new ApiError(status, data?.message ?? "failed to create namespace");
  }
  await k8sOk("POST", `/api/v1/namespaces/${name}/resourcequotas`, {
    apiVersion: "v1", kind: "ResourceQuota",
    metadata: { name: QUOTA_NAME, namespace: name },
    spec: { hard: { ...NS_QUOTA } },
  });
  // A quota'd namespace rejects pods without limits; give defaults for
  // anything created outside the panel.
  await k8sOk("POST", `/api/v1/namespaces/${name}/limitranges`, {
    apiVersion: "v1", kind: "LimitRange",
    metadata: { name: "tenant-defaults", namespace: name },
    spec: {
      limits: [{
        type: "Container",
        default: { cpu: "500m", memory: "512Mi" },
        defaultRequest: { cpu: "500m", memory: "512Mi" },
      }],
    },
  });
}

export async function quotaStatus(ns: string) {
  const { status, data } = await k8s("GET",
    `/api/v1/namespaces/${ns}/resourcequotas/${QUOTA_NAME}`);
  if (status >= 400) return null;
  const hard = data?.status?.hard ?? {};
  const used = data?.status?.used ?? {};
  return {
    cpu: { used: cpuMillis(used["limits.cpu"]),
           hard: cpuMillis(hard["limits.cpu"]) },
    memory: { used: memBytes(used["limits.memory"]),
              hard: memBytes(hard["limits.memory"]) },
    storage: { used: memBytes(used["requests.storage"]),
               hard: memBytes(hard["requests.storage"]) },
  };
}

// ----------------------------------------------------------------- builds

const gitSecretName = (ns: string, name: string) => `git-${ns}-${name}`;

export async function getGitToken(ns: string,
                                  name: string): Promise<string | null> {
  const { status, data } = await k8s("GET",
    `/api/v1/namespaces/${config.buildsNs}/secrets/${gitSecretName(ns, name)}`);
  if (status !== 200) return null;
  const tok = data?.data?.token;
  return tok ? Buffer.from(tok, "base64").toString() : null;
}

export async function saveGitToken(ns: string, name: string,
                                   token: string): Promise<void> {
  await k8s("DELETE",
    `/api/v1/namespaces/${config.buildsNs}/secrets/${gitSecretName(ns, name)}`);
  await k8sOk("POST", `/api/v1/namespaces/${config.buildsNs}/secrets`, {
    apiVersion: "v1", kind: "Secret",
    metadata: { name: gitSecretName(ns, name), namespace: config.buildsNs },
    stringData: { token },
  });
}

export async function appJobs(ns: string, name?: string): Promise<any[]> {
  let selector = `${TENANT_NS_LABEL}=${ns}`;
  if (name) selector += `,app=${name}`;
  const { status, data } = await k8s("GET",
    `/apis/batch/v1/namespaces/${config.buildsNs}/jobs${sel(selector)}`);
  const items: any[] = status === 200 ? data.items ?? [] : [];
  items.sort((a, b) => (a.metadata?.creationTimestamp ?? "")
    .localeCompare(b.metadata?.creationTimestamp ?? ""));
  return items;
}

export function jobPhase(job: any): "active" | "succeeded" | "failed" {
  for (const cond of job?.status?.conditions ?? []) {
    if (cond.type === "Failed" && cond.status === "True") return "failed";
    if (cond.type === "Complete" && cond.status === "True") {
      return "succeeded";
    }
  }
  if (job?.status?.succeeded) return "succeeded";
  return "active";
}

export function jobPendingRollout(job: any): boolean {
  return jobPhase(job) === "succeeded"
    && job?.metadata?.annotations?.[DEPLOYED_ANN] !== "true";
}

export async function createBuildJob(spec: AppSpec): Promise<void> {
  const { ns, name } = spec;
  const source = spec.source!;
  const token = await getGitToken(ns, name);
  const args = [
    "build",
    "--frontend", "dockerfile.v0",
    "--opt", `context=${gitUrl(source.repo)}#${source.branch}`,
    "--opt", `filename=${source.dockerfile || "Dockerfile"}`,
    "--output",
    `type=image,name=${spec.image},push=true,registry.insecure=true`,
  ];
  const container: any = {
    name: "build",
    image: config.buildkitImage,
    command: ["buildctl-daemonless.sh"],
    args,
    env: [{ name: "BUILDKITD_FLAGS",
            value: "--oci-worker-no-process-sandbox" }],
    resources: {
      requests: { cpu: "500m", memory: "1Gi" },
      limits: { cpu: "2", memory: "3Gi" },
    },
    securityContext: {
      runAsUser: 1000,
      runAsGroup: 1000,
      seccompProfile: { type: "Unconfined" },
    },
    volumeMounts: [{ name: "buildkitd",
                     mountPath: "/home/user/.local/share/buildkit" }],
  };
  if (token) {
    container.env.push({
      name: "GIT_AUTH_TOKEN",
      valueFrom: { secretKeyRef: { name: gitSecretName(ns, name),
                                   key: "token" } },
    });
    container.args.push("--secret", "id=GIT_AUTH_TOKEN,env=GIT_AUTH_TOKEN");
  }
  await k8sOk("POST",
    `/apis/batch/v1/namespaces/${config.buildsNs}/jobs`, {
      apiVersion: "batch/v1", kind: "Job",
      metadata: {
        generateName: `build-${name.slice(0, 20)}-`,
        namespace: config.buildsNs,
        labels: { [TENANT_NS_LABEL]: ns, app: name },
        annotations: { [SPEC_ANN]: JSON.stringify(spec),
                       [SHA_ANN]: spec.sha! },
      },
      spec: {
        backoffLimit: 1,
        activeDeadlineSeconds: 1800,
        ttlSecondsAfterFinished: 21600,
        template: {
          metadata: {
            labels: { [TENANT_NS_LABEL]: ns, app: name },
            annotations: {
              "container.apparmor.security.beta.kubernetes.io/build":
                "unconfined",
            },
          },
          spec: {
            restartPolicy: "Never",
            containers: [container],
            volumes: [{ name: "buildkitd", emptyDir: {} }],
          },
        },
      },
    });
}

// ------------------------------------------------------------------- apps

export async function listApps(ns: string): Promise<any[]> {
  const managed = sel(`${MANAGED_LABEL}=true`);
  const [deploys, services, pvcs, jobs] = await Promise.all([
    k8sOk("GET", `/apis/apps/v1/namespaces/${ns}/deployments${managed}`),
    k8sOk("GET", `/api/v1/namespaces/${ns}/services${managed}`),
    k8sOk("GET",
      `/api/v1/namespaces/${ns}/persistentvolumeclaims${managed}`),
    appJobs(ns),
  ]);

  const nodePorts = new Map<string, number>();
  for (const svc of services.items ?? []) {
    const app = svc.metadata?.labels?.app;
    const port = svc.spec?.ports?.[0]?.nodePort;
    if (app && port) nodePorts.set(app, port);
  }
  const disks = new Map<string, string>();
  for (const pvc of pvcs.items ?? []) {
    const app = pvc.metadata?.labels?.app;
    if (app) disks.set(app, pvc.spec.resources.requests.storage);
  }
  const jobsByApp = new Map<string, any[]>();
  for (const job of jobs) {
    const app = job.metadata?.labels?.app;
    if (!app) continue;
    if (!jobsByApp.has(app)) jobsByApp.set(app, []);
    jobsByApp.get(app)!.push(job);
  }

  const apps: any[] = [];
  const seen = new Set<string>();
  for (const dep of deploys.items ?? []) {
    const name = dep.metadata.name;
    seen.add(name);
    const ann = dep.metadata.annotations ?? {};
    const source: Source | null = ann[SOURCE_ANN]
      ? JSON.parse(ann[SOURCE_ANN]) : null;
    const container = dep.spec.template.spec.containers[0];
    const limits = container.resources?.limits ?? {};
    const ready = dep.status?.readyReplicas ?? 0;
    const replicas = dep.spec.replicas ?? 1;
    let status = ready >= replicas && replicas > 0 ? "running" : "pending";
    const jlist = jobsByApp.get(name);
    if (jlist?.length) {
      const last = jlist[jlist.length - 1];
      const jann = last.metadata.annotations ?? {};
      if (jobPhase(last) === "active" || jobPendingRollout(last)) {
        status = "building";
      } else if (jobPhase(last) === "failed"
                 && jann[SHA_ANN] !== ann[SHA_ANN]) {
        status = "build-failed";
      }
    }
    apps.push({
      name,
      image: container.image,
      cpu: limits.cpu ?? "",
      memory: limits.memory ?? "",
      disk: disks.get(name) ?? "",
      ready,
      replicas,
      nodePort: nodePorts.get(name) ?? null,
      created: dep.metadata.creationTimestamp ?? "",
      status,
      sha: (ann[SHA_ANN] ?? "").slice(0, 12),
      repo: source?.repo ?? null,
      branch: source?.branch ?? null,
    });
  }

  // First builds: no Deployment yet, the spec lives on the build Job.
  for (const [name, jlist] of [...jobsByApp.entries()].sort()) {
    if (seen.has(name)) continue;
    const job = jlist[jlist.length - 1];
    let spec: AppSpec;
    try {
      spec = JSON.parse(job.metadata.annotations?.[SPEC_ANN] ?? "{}");
    } catch {
      continue;
    }
    apps.push({
      name,
      image: spec.image ?? "",
      cpu: spec.cpu ?? "",
      memory: spec.memory ?? "",
      disk: spec.disk ?? "",
      ready: 0,
      replicas: 1,
      nodePort: null,
      created: job.metadata.creationTimestamp ?? "",
      status: jobPhase(job) === "failed" ? "build-failed" : "building",
      sha: (spec.sha ?? "").slice(0, 12),
      repo: spec.source?.repo ?? null,
      branch: spec.source?.branch ?? null,
    });
  }
  return apps;
}

export function parseEnv(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value;
  const env: Array<Record<string, unknown>> = [];
  for (let line of String(value ?? "").split("\n")) {
    line = line.trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    const key = eq < 0 ? "" : line.slice(0, eq);
    if (eq < 0 || !ENV_NAME_RE.test(key)) {
      throw new ApiError(400,
        `bad env line '${line}' -- use KEY=value, one per line`);
    }
    env.push({ name: key, value: line.slice(eq + 1) });
  }
  return env;
}

function normalizeSpec(ns: string, payload: any): AppSpec {
  const { name, cpu, memory, disk, port } = payload ?? {};
  if (!NAME_RE.test(name ?? "")) {
    throw new ApiError(400,
      "name must be lowercase alphanumeric/dashes, max 31 chars");
  }
  if (!CPU_SIZES.includes(cpu) || !MEM_SIZES.includes(memory)
      || !DISK_SIZES.includes(disk)) {
    throw new ApiError(400, "invalid size selection");
  }
  if (port !== null && port !== undefined
      && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new ApiError(400, "port must be 1-65535");
  }
  return { ns, name, image: "", port: port ?? null, cpu, memory, disk,
           env: parseEnv(payload?.env) };
}

function normalizeSource(payload: any): { source: Source;
                                          token: string | null } {
  const src = payload?.source ?? {};
  const repo = String(src.repo ?? "").trim();
  const branch = String(src.branch ?? "main").trim() || "main";
  const dockerfile = String(src.dockerfile ?? "Dockerfile").trim()
    || "Dockerfile";
  const token = String(src.token ?? "").trim();
  if (!REPO_RE.test(repo)) {
    throw new ApiError(400, "repo must be an http(s) git URL");
  }
  if (!BRANCH_RE.test(branch)) throw new ApiError(400, "bad branch name");
  if (!PATH_RE.test(dockerfile)) {
    throw new ApiError(400, "bad Dockerfile path");
  }
  return { source: { repo, branch, dockerfile }, token: token || null };
}

async function checkQuota(ns: string, spec: AppSpec): Promise<void> {
  const quota = await quotaStatus(ns);
  if (!quota) return;
  if (cpuMillis(spec.cpu) > quota.cpu.hard - quota.cpu.used) {
    throw new ApiError(409, "not enough vCPU left in the namespace quota");
  }
  if (memBytes(spec.memory) > quota.memory.hard - quota.memory.used) {
    throw new ApiError(409, "not enough RAM left in the namespace quota");
  }
  if (spec.disk
      && memBytes(spec.disk) > quota.storage.hard - quota.storage.used) {
    throw new ApiError(409, "not enough disk left in the namespace quota");
  }
}

export async function deployApp(spec: AppSpec): Promise<void> {
  const { ns, name } = spec;
  const labels = { app: name, [MANAGED_LABEL]: "true" };
  const annotations: Record<string, string> = {};
  if (spec.source) {
    annotations[SOURCE_ANN] = JSON.stringify(spec.source);
    annotations[SHA_ANN] = spec.sha ?? "";
  }
  const container: any = {
    name,
    image: spec.image,
    resources: {
      requests: { cpu: spec.cpu, memory: spec.memory },
      limits: { cpu: spec.cpu, memory: spec.memory },
    },
  };
  if (spec.env.length) container.env = spec.env;
  if (spec.port) container.ports = [{ containerPort: spec.port }];
  const podSpec: any = { containers: [container] };

  let pvcCreated = false;
  if (spec.disk) {
    const { status, data } = await k8s("POST",
      `/api/v1/namespaces/${ns}/persistentvolumeclaims`, {
        apiVersion: "v1", kind: "PersistentVolumeClaim",
        metadata: { name: `${name}-data`, namespace: ns, labels },
        spec: {
          accessModes: ["ReadWriteOnce"],
          resources: { requests: { storage: spec.disk } },
        },
      });
    if (status === 200 || status === 201) pvcCreated = true;
    else if (status !== 409) {
      throw new ApiError(status, data?.message ?? "pvc creation failed");
    }
    container.volumeMounts = [{ name: "data", mountPath: "/data" }];
    podSpec.volumes = [{ name: "data",
                         persistentVolumeClaim:
                           { claimName: `${name}-data` } }];
  }

  try {
    await k8sOk("POST", `/apis/apps/v1/namespaces/${ns}/deployments`, {
      apiVersion: "apps/v1", kind: "Deployment",
      metadata: { name, namespace: ns, labels, annotations },
      spec: {
        replicas: 1,
        strategy: { type: "Recreate" },
        selector: { matchLabels: { app: name } },
        template: { metadata: { labels }, spec: podSpec },
      },
    });
  } catch (err) {
    if (pvcCreated) {
      await k8s("DELETE",
        `/api/v1/namespaces/${ns}/persistentvolumeclaims/${name}-data`);
    }
    throw err;
  }

  if (spec.port) {
    const { status, data } = await k8s("POST",
      `/api/v1/namespaces/${ns}/services`, {
        apiVersion: "v1", kind: "Service",
        metadata: { name, namespace: ns, labels },
        spec: {
          type: "NodePort",
          selector: { app: name },
          ports: [{ port: spec.port, targetPort: spec.port }],
        },
      });
    if (status >= 400 && status !== 409) {
      await deleteApp(ns, name);
      throw new ApiError(status,
        data?.message ?? "service creation failed");
    }
  }
}

export async function setDeploymentImage(ns: string, name: string,
                                         image: string,
                                         sha: string): Promise<void> {
  await k8sOk("PATCH", `/apis/apps/v1/namespaces/${ns}/deployments/${name}`,
    {
      metadata: { annotations: { [SHA_ANN]: sha } },
      spec: { template: { spec: { containers: [{ name, image }] } } },
    },
    "application/strategic-merge-patch+json");
}

export async function createApp(ns: string, payload: any):
    Promise<{ building: boolean; sha?: string }> {
  const spec = normalizeSpec(ns, payload);
  await checkQuota(ns, spec);
  const { status } = await k8s("GET",
    `/apis/apps/v1/namespaces/${ns}/deployments/${spec.name}`);
  if (status === 200) {
    throw new ApiError(409, `an app named '${spec.name}' already exists`);
  }

  if (payload?.source) {
    const { source, token } = normalizeSource(payload);
    const jobs = await appJobs(ns, spec.name);
    const last = jobs[jobs.length - 1];
    if (last && (jobPhase(last) === "active" || jobPendingRollout(last))) {
      throw new ApiError(409, "this app is already being built");
    }
    if (token) await saveGitToken(ns, spec.name, token);
    const sha = await gitHeadSha(source.repo, source.branch,
      token ?? await getGitToken(ns, spec.name));
    spec.source = source;
    spec.sha = sha;
    spec.image =
      `${config.registry}/${ns}/${spec.name}:${sha.slice(0, 12)}`;
    await createBuildJob(spec);
    return { building: true, sha: sha.slice(0, 12) };
  }

  const image = payload?.image ?? "";
  if (!image || !IMAGE_RE.test(image)) {
    throw new ApiError(400, "image looks invalid");
  }
  spec.image = image;
  await deployApp(spec);
  return { building: false };
}

export async function specFromDeployment(ns: string, dep: any,
                                         source: Source,
                                         sha: string): Promise<AppSpec> {
  const name = dep.metadata.name;
  const container = dep.spec.template.spec.containers[0];
  const limits = container.resources?.limits ?? {};
  const { status, data } = await k8s("GET",
    `/api/v1/namespaces/${ns}/persistentvolumeclaims/${name}-data`);
  return {
    ns, name,
    image: `${config.registry}/${ns}/${name}:${sha.slice(0, 12)}`,
    port: container.ports?.[0]?.containerPort ?? null,
    cpu: limits.cpu ?? "500m",
    memory: limits.memory ?? "512Mi",
    disk: status === 200 ? data.spec.resources.requests.storage : "",
    env: container.env ?? [],
    source, sha,
  };
}

export async function rebuildApp(ns: string, name: string): Promise<string> {
  if (!NAME_RE.test(name)) throw new ApiError(400, "bad app name");
  const jobs = await appJobs(ns, name);
  const last = jobs[jobs.length - 1];
  if (last && jobPhase(last) === "active") {
    throw new ApiError(409, "a build is already running");
  }
  const { status, data: dep } = await k8s("GET",
    `/apis/apps/v1/namespaces/${ns}/deployments/${name}`);
  let spec: AppSpec;
  if (status === 200) {
    const ann = dep.metadata.annotations ?? {};
    if (!ann[SOURCE_ANN]) {
      throw new ApiError(400,
        "app was deployed from an image, nothing to build");
    }
    const source: Source = JSON.parse(ann[SOURCE_ANN]);
    const sha = await gitHeadSha(source.repo, source.branch,
      await getGitToken(ns, name));
    spec = await specFromDeployment(ns, dep, source, sha);
  } else if (last) {
    spec = JSON.parse(last.metadata.annotations[SPEC_ANN]);
    const sha = await gitHeadSha(spec.source!.repo, spec.source!.branch,
      await getGitToken(ns, name));
    spec.sha = sha;
    spec.image = `${config.registry}/${ns}/${name}:${sha.slice(0, 12)}`;
  } else {
    throw new ApiError(404, "no such app");
  }
  await createBuildJob(spec);
  return spec.sha!;
}

export async function buildLogs(ns: string, name: string): Promise<string> {
  const jobs = await appJobs(ns, name);
  if (!jobs.length) throw new ApiError(404, "no builds for this app");
  const jobName = jobs[jobs.length - 1].metadata.name;
  const selector = `${TENANT_NS_LABEL}=${ns},app=${name}`;
  const { status, data } = await k8s("GET",
    `/api/v1/namespaces/${config.buildsNs}/pods${sel(selector)}`);
  const pods = (status === 200 ? data.items ?? [] : [])
    .filter((p: any) => p.metadata?.labels?.["job-name"] === jobName)
    .sort((a: any, b: any) => (a.metadata.creationTimestamp ?? "")
      .localeCompare(b.metadata.creationTimestamp ?? ""));
  if (!pods.length) {
    return `build ${jobName}: no pod yet (queued behind another build, `
      + "or already cleaned up)";
  }
  const pod = pods[pods.length - 1].metadata.name;
  return k8sText(`/api/v1/namespaces/${config.buildsNs}/pods/${pod}/log`
    + "?container=build&tailLines=300");
}

export async function deleteApp(ns: string, name: string): Promise<void> {
  if (!NAME_RE.test(name)) throw new ApiError(400, "bad app name");
  const jobs = await appJobs(ns, name);
  const { status, data: dep } = await k8s("GET",
    `/apis/apps/v1/namespaces/${ns}/deployments/${name}`);
  if (status === 404 && !jobs.length) {
    throw new ApiError(404, "no such app");
  }
  if (status === 200) {
    if (dep.metadata?.labels?.[MANAGED_LABEL] !== "true") {
      throw new ApiError(403, "not a panel-managed app");
    }
    await k8s("DELETE",
      `/apis/apps/v1/namespaces/${ns}/deployments/${name}`);
  }
  await k8s("DELETE", `/api/v1/namespaces/${ns}/services/${name}`);
  await k8s("DELETE",
    `/api/v1/namespaces/${ns}/persistentvolumeclaims/${name}-data`);
  for (const job of jobs) {
    await k8s("DELETE",
      `/apis/batch/v1/namespaces/${config.buildsNs}/jobs/`
      + `${job.metadata.name}?propagationPolicy=Background`);
  }
  await k8s("DELETE",
    `/api/v1/namespaces/${config.buildsNs}/secrets/${gitSecretName(ns, name)}`);
}
