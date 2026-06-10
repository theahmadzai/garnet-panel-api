// Two loops: the watcher rolls out finished builds, the poller starts new
// builds when a tracked branch moves. State lives entirely in Kubernetes
// (Job annotations), so restarts are safe.
import {
  config, DEPLOYED_ANN, MANAGED_LABEL, SHA_ANN, SOURCE_ANN, SPEC_ANN,
  TENANT_NS_LABEL,
} from "./config.js";
import {
  appJobs, createBuildJob, deployApp, getGitToken, jobPendingRollout,
  jobPhase, listTenantNamespaces, setDeploymentImage, specFromDeployment,
} from "./cluster.js";
import type { AppSpec, Source } from "./cluster.js";
import { gitHeadSha } from "./git.js";
import { k8s } from "./k8s.js";

export async function watchBuildsOnce(): Promise<void> {
  const { status, data } = await k8s("GET",
    `/apis/batch/v1/namespaces/${config.buildsNs}/jobs`);
  if (status !== 200) return;
  for (const job of data.items ?? []) {
    const ann = job.metadata?.annotations ?? {};
    if (!ann[SPEC_ANN] || ann[DEPLOYED_ANN] === "true") continue;
    if (jobPhase(job) !== "succeeded") continue;
    let spec: AppSpec;
    try {
      spec = JSON.parse(ann[SPEC_ANN]);
    } catch {
      continue;
    }
    const { ns, name } = spec;
    try {
      const { status: st } = await k8s("GET",
        `/apis/apps/v1/namespaces/${ns}/deployments/${name}`);
      if (st === 200) {
        await setDeploymentImage(ns, name, spec.image, spec.sha!);
      } else {
        await deployApp(spec);
      }
    } catch (err) {
      console.error(`watcher: rollout of ${ns}/${name} failed: ${err}`);
      continue;
    }
    await k8s("PATCH",
      `/apis/batch/v1/namespaces/${config.buildsNs}/jobs/`
      + job.metadata.name,
      { metadata: { annotations: { [DEPLOYED_ANN]: "true" } } },
      "application/strategic-merge-patch+json");
    console.log(`watcher: rolled out ${ns}/${name} @ `
      + spec.sha!.slice(0, 12));
  }
}

export async function pollSourcesOnce(): Promise<void> {
  for (const ns of await listTenantNamespaces()) {
    const { status, data } = await k8s("GET",
      `/apis/apps/v1/namespaces/${ns}/deployments`
      + `?labelSelector=${encodeURIComponent(`${MANAGED_LABEL}=true`)}`);
    if (status !== 200) continue;
    for (const dep of data.items ?? []) {
      const ann = dep.metadata?.annotations ?? {};
      if (!ann[SOURCE_ANN]) continue;
      const name = dep.metadata.name;
      let source: Source;
      let head: string;
      try {
        source = JSON.parse(ann[SOURCE_ANN]);
        head = await gitHeadSha(source.repo, source.branch,
          await getGitToken(ns, name));
      } catch (err) {
        console.error(`poller: ${ns}/${name}: ${err}`);
        continue;
      }
      if (head === ann[SHA_ANN]) continue;
      const jobs = await appJobs(ns, name);
      const last = jobs[jobs.length - 1];
      if (last) {
        const jann = last.metadata.annotations ?? {};
        if (jobPhase(last) === "active" || jobPendingRollout(last)) {
          continue;
        }
        // A sha that failed to build isn't retried on every poll;
        // push a fix or hit Rebuild.
        if (jobPhase(last) === "failed" && jann[SHA_ANN] === head) {
          continue;
        }
      }
      try {
        const spec = await specFromDeployment(ns, dep, source, head);
        await createBuildJob(spec);
        console.log(`poller: building ${ns}/${name} @ `
          + head.slice(0, 12));
      } catch (err) {
        console.error(
          `poller: build of ${ns}/${name} failed to start: ${err}`);
      }
    }
  }
}

export function startBackground(): void {
  let untilPoll = 0;
  const tick = async () => {
    try {
      await watchBuildsOnce();
    } catch (err) {
      console.error(`watcher error: ${err}`);
    }
    if (untilPoll <= 0) {
      try {
        await pollSourcesOnce();
      } catch (err) {
        console.error(`poller error: ${err}`);
      }
      untilPoll = config.pollIntervalSec;
    }
    untilPoll -= config.watchIntervalSec;
  };
  void tick();
  setInterval(() => void tick(), config.watchIntervalSec * 1000);
}
