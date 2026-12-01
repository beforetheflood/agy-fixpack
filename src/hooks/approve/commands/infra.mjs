// Containers, clusters, forges and cloud CLIs (docker, kubectl, helm, gh, glab, terraform, ...): allowlist of
// read-only subcommands (plus docker build with workspace-only context and no secrets); options are not
// allowlisted, only a few are denylisted. Everything else is grey.

import { approve, grey, refsVerdict, writePaths } from "./common.mjs";

export function classifyInfra(n, args, st, opts) {
  const t = args.map((w) => w.text);
  const pos = t.filter((x) => !x.startsWith("-"));
  const sub = (pos[0] || "").toLowerCase();
  if (n === "docker" || n === "podman" || n === "nerdctl") {
    if (["ps", "images", "image", "logs", "inspect", "version", "info", "stats", "top", "port", "diff", "history", "events", "search", "manifest", "context", "buildx", "build", "system", "volume", "network", "container"].includes(sub)) {
      const action = (pos[1] || "").toLowerCase();
      if (["image", "volume", "network", "container", "context", "system", "buildx", "manifest"].includes(sub)) {
        return /^(?:ls|list|inspect|df|info|history|show|du|version|bake)?$/.test(action) && !(sub === "buildx" && /^(?:create|rm|prune|use)$/.test(action)) ? approve(`${n} ${sub} ${action}`.trim()) : grey(`${n} ${sub} ${action}`);
      }
      if (sub === "build" && t.some((x) => x === "--push" || x.startsWith("--output") || x === "-o")) return grey(`${n} build --push/--output`);
      if (sub === "build") {
        // Secrets and the SSH agent are handed to the build; a context, Dockerfile or named context outside the
        // workspace sends those files into the image.
        if (t.some((x) => /^--(?:secret|ssh)(?:=|$)/.test(x))) return grey(`${n} build passes secrets or the SSH agent`);
        const refs = refsVerdict(args.slice(t.indexOf("build") + 1), st, opts.ctx, `${n} build`);
        if (refs) return refs;
      }
      return approve(`${n} ${sub}`);
    }
    if (sub === "compose" || n === "docker-compose") {
      const action = (n === "docker-compose" ? sub : pos[1] || "").toLowerCase();
      return /^(?:ps|logs|config|ls|images|top|version|port|events|build)$/.test(action) ? approve(`compose ${action}`) : grey(`compose ${action}`);
    }
    return grey(`${n} ${sub}`);
  }
  if (n === "docker-compose") {
    return /^(?:ps|logs|config|ls|images|top|version|port|events|build)$/.test(sub) ? approve(`docker-compose ${sub}`) : grey(`docker-compose ${sub}`);
  }
  if (n === "kubectl" || n === "oc" || n === "k") {
    if (["get", "describe", "logs", "version", "top", "explain", "api-resources", "api-versions", "cluster-info", "events", "auth", "diff", "wait"].includes(sub)) {
      if (sub === "auth" && pos[1] !== "can-i" && pos[1] !== "whoami") return grey("kubectl auth");
      if (sub === "get" && /secrets?/.test(pos.slice(1).join(" "))) return grey("kubectl get secrets");
      return approve(`kubectl ${sub}`);
    }
    if (sub === "config") return /^(?:get-contexts|current-context|get-clusters|get-users)$/.test(pos[1] || "") || (pos[1] === "view" && !t.includes("--raw")) ? approve(`kubectl config ${pos[1]}`) : grey(`kubectl config ${pos[1] || ""}`);
    return grey(`kubectl ${sub}`);
  }
  if (n === "helm") return /^(?:list|ls|status|history|template|lint|show|inspect|get|search|version|env|dependency|dep)$/.test(sub) ? approve(`helm ${sub}`) : grey(`helm ${sub}`);
  if (n === "gh") {
    const action = (pos[1] || "").toLowerCase();
    if (["pr", "issue", "run", "release", "workflow", "repo", "gist", "label", "cache", "ruleset", "variable", "project", "search", "browse", "status", "codespace", "attestation"].includes(sub)) {
      if (sub === "status") return approve("gh status");
      if (sub === "search") return approve("gh search");
      if (/^(?:view|list|ls|status|diff|checks|watch|download)$/.test(action)) {
        if (action === "download") {
          const dirIdx = t.findIndex((x) => x === "-D" || x === "--dir");
          return dirIdx >= 0 ? writePaths([args[dirIdx + 1]].filter(Boolean), st, opts.ctx) : approve(`gh ${sub} download`);
        }
        if (sub === "repo" && action === "view") return approve("gh repo view");
        if (sub === "codespace" || sub === "variable" || sub === "browse") return grey(`gh ${sub} ${action}`);
        return approve(`gh ${sub} ${action}`);
      }
      if (sub === "pr" && action === "checkout") return approve("gh pr checkout");
      if (sub === "repo" && action === "clone") return approve("gh repo clone");
      return grey(`gh ${sub} ${action}`);
    }
    if (sub === "auth") return pos[1] === "status" && !t.includes("--show-token") && !t.includes("-t") ? approve("gh auth status") : grey(`gh auth ${pos[1] || ""}`);
    if (sub === "api") {
      if (t.some((x) => /^(?:-X|--method|-f|-F|--field|--raw-field|--input)$/.test(x.split("=")[0]))) return grey("gh api write");
      if (/graphql/.test(pos[1] || "")) return grey("gh api graphql");
      return approve("gh api GET");
    }
    if (sub === "--version" || sub === "version" || sub === "help") return approve("gh version");
    return grey(`gh ${sub}`);
  }
  if (n === "glab") return /^(?:mr|issue|ci|repo|release)$/.test(sub) && /^(?:view|list|status|diff|trace|lint)$/.test(pos[1] || "") ? approve(`glab ${sub} ${pos[1]}`) : grey(`glab ${sub}`);
  return null;
}

export function classifyCloudCli(n, args, st, opts) {
  const t = args.map((w) => w.text);
  if (n === "ssh-keygen") return t.includes("-l") || t.includes("-F") ? approve("ssh-keygen fingerprint/lookup") : grey("ssh-keygen");
  if (n === "terraform" || n === "tofu") return /^(?:fmt|validate|version|providers|graph)$/.test(t[0] || "") ? approve(`${n} ${t[0]}`) : grey(`${n} ${t[0] || ""}`);
  return grey(`${n} touches cloud accounts or secret stores`);
}
