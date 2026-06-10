import { ApiError } from "./k8s.js";
import { SHA_RE } from "./config.js";

export function gitUrl(repo: string): string {
  const url = repo.replace(/\/+$/, "");
  return url.endsWith(".git") ? url : `${url}.git`;
}

// Resolve a branch head via git smart-HTTP (works for GitHub, GitLab,
// Gitea; no API rate limits). Response is pkt-line framed:
// 4 hex digits length, then payload.
export async function gitHeadSha(repo: string, branch: string,
                                 token?: string | null): Promise<string> {
  const headers: Record<string, string> = { "user-agent": "garnet-panel" };
  if (token) {
    headers.authorization = "Basic "
      + Buffer.from(`x-access-token:${token}`).toString("base64");
  }
  let res: Response;
  try {
    res = await fetch(`${gitUrl(repo)}/info/refs?service=git-upload-pack`,
                      { headers, signal: AbortSignal.timeout(15000) });
  } catch (err) {
    throw new ApiError(400, `git repo not reachable: ${err}`);
  }
  if (!res.ok) {
    throw new ApiError(400, `git repo not reachable (HTTP ${res.status})`
      + " -- private repos need a token");
  }
  const data = Buffer.from(await res.arrayBuffer());
  const want = `refs/heads/${branch}`;
  let i = 0;
  while (i + 4 <= data.length) {
    const n = parseInt(data.subarray(i, i + 4).toString(), 16);
    if (Number.isNaN(n)) break;
    if (n === 0) {
      i += 4;
      continue;
    }
    let line = data.subarray(i + 4, i + n).toString("utf8");
    i += n;
    line = line.split("\0")[0].trim();
    if (line.startsWith("#") || !line.includes(" ")) continue;
    const sp = line.indexOf(" ");
    const sha = line.slice(0, sp);
    const ref = line.slice(sp + 1).trim();
    if (ref === want && SHA_RE.test(sha)) return sha;
  }
  throw new ApiError(400, `branch '${branch}' not found in repo`);
}
