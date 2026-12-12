// adapters.ts — persistence backends for commitBoundary.
//
// Token model: adapters accept a static token string OR a () => string getter.
// The getter is resolved per request, so a token can be entered at runtime
// (CMS bar) and never has to live in the HTML source.

import { CommitConflict } from "./commit.js";

export interface Adapter {
  load(): Promise<{ snapshot: any; version: string | null } | null>;
  persist: (snapshot: any, context: { version: string | null; label: string }) => Promise<{ version?: string | null }>;
}

/** A static token or a lazy getter resolved per request. */
export type TokenSource = string | (() => string | null | undefined);

const resolveToken = (t?: TokenSource): string | null => {
  const v = typeof t === "function" ? t() : t;
  return v ?? null;
};

const isLoopback = (url: string) =>
  /^http:\/\/(localhost|127\.0\.0\.1)([:/]|$)/i.test(url);

/** Guard against tokens crossing the wire in cleartext. */
function assertSecureTransport(url: string, adapter: string, allowInsecure?: boolean) {
  if (/^http:\/\//i.test(url) && !isLoopback(url)) {
    if (!allowInsecure) {
      throw new Error(
        `[RatatUI] ${adapter} endpoint uses http:// — the token would be transmitted in cleartext. ` +
        `Use https://, or pass { allowInsecure: true } to override.`
      );
    }
    console.warn(`[RatatUI] ${adapter} endpoint uses http:// — token transmitted in cleartext (allowInsecure).`);
  }
}

// UTF-8-safe base64 (btoa/atob only round-trip Latin-1 — emoji and CJK break).
const utf8ToBase64 = (s: string): string => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const base64ToUtf8 = (b64: string): string => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
};

/** Normalize an ETag: strip weak validator prefix so comparisons are stable. */
const normalizeETag = (etag: string | null): string | null =>
  etag ? etag.replace(/^W\//, "").replace(/^"|"$/g, "") : null;

// ── localStorage ──────────────────────────────────────────────────────────────

export function localAdapter(storageKey: string): Adapter {
  // NOTE: localStorage persists data only in this one browser. It has no
  // authentication — anyone who discovers the #edit URL can modify and publish
  // content. For production use, prefer a remote adapter (github, rest, cf, pinata).
  return {
    async load() {
      const raw = localStorage.getItem(storageKey);
      return raw ? JSON.parse(raw) : null;
    },
    async persist(snapshot, { version }) {
      const currentVersion = version ? parseInt(version, 10) : 0;
      const next = currentVersion + 1;
      localStorage.setItem(storageKey, JSON.stringify({ snapshot, version: String(next) }));
      return { version: String(next) };
    },
  };
}

// ── Generic REST (PUT with ETag) ──────────────────────────────────────────────

export function restAdapter(
  url: string,
  options: { fetchImpl?: typeof fetch; headers?: Record<string, string>; token?: TokenSource; allowInsecure?: boolean } = {}
): Adapter {
  const { fetchImpl = fetch, headers = {}, token, allowInsecure } = options;
  assertSecureTransport(url, "restAdapter", allowInsecure);
  const hdrs = (): Record<string, string> => {
    const t = resolveToken(token);
    return t ? { ...headers, Authorization: `Bearer ${t}` } : { ...headers };
  };

  return {
    async load() {
      const res = await fetchImpl(url, { headers: hdrs() });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`[RatatUI] load failed: ${res.status}`);
      return { snapshot: await res.json(), version: normalizeETag(res.headers.get("ETag")) };
    },
    async persist(snapshot, { version }) {
      const res = await fetchImpl(url, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(version ? { "If-Match": version } : {}),
          ...hdrs(),
        },
        body: JSON.stringify(snapshot),
      });
      if (res.status === 409 || res.status === 412) {
        const server = await res.json().catch(() => null);
        const etag = normalizeETag(res.headers.get("ETag"));
        throw new CommitConflict(server, etag);
      }
      if (!res.ok) throw new Error(`[RatatUI] persist failed: ${res.status}`);
      const result = { version: normalizeETag(res.headers.get("ETag")) };
      warnIfNoVersion(result, "restAdapter");
      return result;
    },
  };
}

function warnIfNoVersion(result: { version?: string | null } | undefined, adapter: string) {
  if (!result || result.version == null) {
    console.warn(
      `[RatatUI] ${adapter} persist returned no version — the next save will be an unguarded write.`
    );
  }
}

// ── GitHub (commits a JSON file to a repo) ────────────────────────────────────
// Usage: githubAdapter({ owner: "you", repo: "site", path: "content/page.json", token: "ghp_..." })
// Token needs `repo` or `contents:write` scope — and is optional: public repos load
// unauthenticated, so a token is only required to publish (or to read private repos).
// Versioning uses the git blob SHA — if someone else commits between load and persist, GitHub
// returns 409 and we surface a CommitConflict.

export function githubAdapter(opts: {
  owner: string;
  repo: string;
  path: string;
  token?: TokenSource;
  branch?: string;
  fetchImpl?: typeof fetch;
}): Adapter {
  const { owner, repo, path, token, branch = "main", fetchImpl = fetch } = opts;
  const api = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeURIComponent(path)}`;
  const hdrs = (): Record<string, string> => {
    const h: Record<string, string> = {
      Accept: "application/vnd.github.v3+json",
      "Content-Type": "application/json",
    };
    const t = resolveToken(token);
    if (t) h.Authorization = `Bearer ${t}`;
    return h;
  };

  return {
    async load() {
      const res = await fetchImpl(`${api}?ref=${encodeURIComponent(branch)}`, { headers: hdrs() });
      if (res.status === 404) return null; // file doesn't exist yet
      if (!res.ok) throw new Error(`[RatatUI] github load: ${res.status}`);
      const json = await res.json();
      // content is base64-encoded (UTF-8-safe: emoji/CJK round-trip correctly)
      const snapshot = JSON.parse(base64ToUtf8(json.content.replace(/\n/g, "")));
      return { snapshot, version: json.sha };
    },
    async persist(snapshot, { version }) {
      const body: any = {
        message: `[RatatUI] update ${path}`,
        content: utf8ToBase64(JSON.stringify(snapshot, null, 2)),
        branch,
      };
      if (version) body.sha = version; // optimistic concurrency via blob SHA
      const res = await fetchImpl(api, { method: "PUT", headers: hdrs(), body: JSON.stringify(body) });
      if (res.status === 409) {
        // SHA mismatch — someone else pushed
        const current = await fetchImpl(`${api}?ref=${encodeURIComponent(branch)}`, { headers: hdrs() });
        if (current.ok) {
          const j = await current.json();
          const serverSnap = JSON.parse(base64ToUtf8(j.content.replace(/\n/g, "")));
          throw new CommitConflict(serverSnap, j.sha);
        }
        throw new CommitConflict(null, null, "GitHub conflict — could not fetch current version");
      }
      if (res.status === 422) {
        // 422 covers many validation failures, not just stale SHAs. Only a
        // SHA mismatch is a real conflict; everything else is a config error.
        const errBody = await res.json().catch(() => null);
        const msg: string = errBody?.message ?? "";
        if (msg.includes("does not match") || msg.includes("sha")) {
          const current = await fetchImpl(`${api}?ref=${encodeURIComponent(branch)}`, { headers: hdrs() });
          if (current.ok) {
            const j = await current.json();
            const serverSnap = JSON.parse(base64ToUtf8(j.content.replace(/\n/g, "")));
            throw new CommitConflict(serverSnap, j.sha);
          }
          throw new CommitConflict(null, null, "GitHub conflict — could not fetch current version");
        }
        throw new Error(`[RatatUI] github persist rejected: ${res.status} ${msg || "(no body)"}`);
      }
      if (!res.ok) throw new Error(`[RatatUI] github persist: ${res.status}`);
      const result = await res.json();
      return { version: result.content.sha };
    },
  };
}

// ── Cloudflare Workers KV ─────────────────────────────────────────────────────
// Points at a Worker URL that wraps KV. The worker is ~30 lines — see docs.
// Protocol: GET returns { snapshot, version }, PUT accepts JSON body,
// expects X-Version header, returns { version } or 409 on conflict.
// Token passed as Bearer auth — the Worker validates it.

export function cfAdapter(
  workerUrl: string,
  options: { token?: TokenSource; fetchImpl?: typeof fetch; allowInsecure?: boolean } = {}
): Adapter {
  const { token, fetchImpl = fetch, allowInsecure } = options;
  assertSecureTransport(workerUrl, "cfAdapter", allowInsecure);
  const hdrs = (): Record<string, string> => {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    const t = resolveToken(token);
    if (t) h.Authorization = `Bearer ${t}`;
    return h;
  };

  return {
    async load() {
      const res = await fetchImpl(workerUrl, { headers: hdrs() });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`[RatatUI] cf load: ${res.status}`);
      const data = await res.json();
      return { snapshot: data.snapshot, version: data.version ?? null };
    },
    async persist(snapshot, { version }) {
      const res = await fetchImpl(workerUrl, {
        method: "PUT",
        headers: { ...hdrs(), ...(version ? { "X-Version": version } : {}) },
        body: JSON.stringify(snapshot),
      });
      if (res.status === 409) {
        const server = await res.json().catch(() => null);
        throw new CommitConflict(server?.snapshot ?? null, server?.version ?? null);
      }
      if (!res.ok) throw new Error(`[RatatUI] cf persist: ${res.status}`);
      const result = await res.json();
      const out = { version: result.version ?? null };
      warnIfNoVersion(out, "cfAdapter");
      return out;
    },
  };
}

// ── IPFS via Pinata Cloud (v3 API) ───────────────────────────────────────────
// Publishes JSON snapshots as public-IPFS uploads. The file `name` is the mutable
// pointer — load() lists files by name (newest first) and reads that CID from a
// gateway. Content-addressed, last-write-wins: no conflict detection.
//
// jwt: a Pinata JWT (Pinata App → API Keys). Needs files:read + files:write scopes.

const PINATA_UPLOADS = "https://uploads.pinata.cloud/v3";
const PINATA_API = "https://api.pinata.cloud/v3";

export function pinataAdapter(opts: {
  name: string;            // logical pointer name for this page's content (e.g. "home")
  jwt?: TokenSource;       // Pinata JWT — lazy getter keeps it out of the HTML
  gateway?: string;        // read gateway (default: https://gateway.pinata.cloud)
  network?: "public" | "private"; // upload network (default: public)
  fetchImpl?: typeof fetch;
}): Adapter {
  const {
    name, jwt, gateway = "https://gateway.pinata.cloud",
    network = "public", fetchImpl = fetch,
  } = opts;
  const safeNetwork = network === "private" ? "private" : "public";

  if (safeNetwork === "public") {
    console.warn(
      `[RatatUI] pinataAdapter: the "${name}" pointer is PUBLIC — anyone with the Pinata ` +
      `JWT (or, for public network, anyone at all) can publish content under this name and ` +
      `it will be rendered into your page. Treat loaded snapshots as untrusted.`
    );
  }

  const authHdrs = (): Record<string, string> => {
    const t = resolveToken(jwt);
    return t ? { Authorization: `Bearer ${t}` } : {};
  };

  // Private uploads are not readable via public gateways; the v3 files/sign
  // endpoint mints a short-lived authenticated gateway URL for one CID.
  async function privateGatewayUrl(cid: string): Promise<string> {
    const signRes = await fetchImpl(
      `${PINATA_API}/files/sign?network=private&cid=${encodeURIComponent(cid)}&expiresIn=300`,
      { method: "POST", headers: authHdrs() }
    );
    if (!signRes.ok) throw new Error(`[RatatUI] pinata sign: ${signRes.status}`);
    const signData = await signRes.json();
    const url = signData?.data;
    if (typeof url !== "string" || !url) throw new Error("[RatatUI] pinata sign: no URL returned");
    return url;
  }

  return {
    async load() {
      // 1. Latest file with this name on the target network (last-write-wins)
      const listRes = await fetchImpl(
        `${PINATA_API}/files/${safeNetwork}?name=${encodeURIComponent(name)}&order=DESC&limit=1`,
        { headers: authHdrs() }
      );
      if (listRes.status === 404) return null;
      if (!listRes.ok) throw new Error(`[RatatUI] pinata list: ${listRes.status}`);
      const listData = await listRes.json();
      const file = listData?.data?.files?.[0];
      if (!file?.cid) return null;
      // 2. Fetch content by CID (signed URL for private network)
      const contentUrl =
        safeNetwork === "private" ? await privateGatewayUrl(file.cid) : `${gateway}/ipfs/${file.cid}`;
      const contentRes = await fetchImpl(contentUrl);
      if (!contentRes.ok) throw new Error(`[RatatUI] pinata fetch: ${contentRes.status}`);
      return { snapshot: await contentRes.json(), version: file.cid };
    },
    async persist(snapshot) {
      const form = new FormData();
      form.append("network", safeNetwork);
      form.append("name", name);
      form.append(
        "file",
        new Blob([JSON.stringify(snapshot)], { type: "application/json" }),
        `${name}.json`
      );
      const res = await fetchImpl(`${PINATA_UPLOADS}/files`, {
        method: "POST",
        headers: authHdrs(), // no Content-Type — multipart boundary is set automatically
        body: form,
      });
      if (!res.ok) throw new Error(`[RatatUI] pinata upload: ${res.status}`);
      const data = await res.json();
      return { version: data?.data?.cid ?? null };
    },
  };
}

// Back-compat alias — the Pinata-backed IPFS adapter.
export const ipfsAdapter = pinataAdapter;
