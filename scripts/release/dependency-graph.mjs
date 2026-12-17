import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

export function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function licenseText(pkg) {
  if (typeof pkg.license === "string") return pkg.license.trim();
  if (pkg.license && typeof pkg.license === "object" && typeof pkg.license.type === "string") {
    return pkg.license.type.trim();
  }
  if (Array.isArray(pkg.licenses)) {
    const values = pkg.licenses
      .map((item) => (typeof item === "string" ? item : item?.type))
      .filter((item) => typeof item === "string" && item.length > 0);
    if (values.length > 0) return values.join(" OR ");
  }
  return "UNLICENSED";
}

export function workspacePackageDirs(root) {
  const dirs = [];
  for (const parent of ["packages", "apps", "integrations"]) {
    const parentDir = path.join(root, parent);
    if (!existsSync(parentDir)) continue;
    for (const name of readdirSync(parentDir).sort(compareCodePoints)) {
      const dir = path.join(parentDir, name);
      if (existsSync(path.join(dir, "package.json"))) dirs.push(dir);
    }
  }
  return dirs;
}

function resolveExternalPackageJson(name, fromDir, optional) {
  const require = createRequire(path.join(fromDir, "package.json"));
  try {
    return { path: require.resolve(`${name}/package.json`) };
  } catch {
    // Exports maps sometimes hide package.json; fall back to the main entry.
  }
  try {
    let dir = path.dirname(require.resolve(name));
    for (let depth = 0; depth < 12; depth += 1) {
      const candidate = path.join(dir, "package.json");
      if (existsSync(candidate)) return { path: candidate };
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // fall through to node_modules walk
  }
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, "node_modules", ...name.split("/"), "package.json");
    if (existsSync(candidate)) return { path: candidate };
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return optional
    ? { missingOptional: true }
    : { missingRequired: true };
}

/**
 * Resolve the installed production dependency graph (dependencies +
 * installed optionalDependencies; devDependencies are never traversed) for
 * the given workspace package directories. Versions and licenses come from
 * the installed node_modules tree (pnpm-lock-pinned), never the network.
 */
export function resolveProductionGraph(root, workspaceDirs) {
  const allWorkspaceDirs = workspacePackageDirs(root);
  const workspaceByName = new Map();
  for (const dir of allWorkspaceDirs) {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    workspaceByName.set(pkg.name, {
      dir,
      pkg,
      relative: path.relative(root, dir).replaceAll("\\", "/"),
    });
  }

  const nodes = new Map(); // id -> node
  const edges = new Map(); // id -> Set<depId>
  const skippedOptional = [];
  const visitedContexts = new Set();
  const failures = [];

  function ensureWorkspace(name) {
    const info = workspaceByName.get(name);
    if (info === undefined) return undefined;
    const id = `${name}@${info.pkg.version}`;
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        name,
        version: String(info.pkg.version),
        license: licenseText(info.pkg),
        workspace: true,
        dir: info.dir,
        optional: false,
        from: null,
      });
      edges.set(id, new Set());
    }
    return id;
  }

  function visit(name, fromDir, fromLabel, optional) {
    if (workspaceByName.has(name)) {
      return ensureWorkspace(name);
    }
    const contextKey = `${fromDir}|${name}`;
    if (visitedContexts.has(contextKey)) {
      // Already traversed from this context; still resolve the id lazily.
    }
    visitedContexts.add(contextKey);
    const resolved = resolveExternalPackageJson(name, fromDir, optional);
    if (resolved.missingOptional === true) {
      skippedOptional.push({ name, from: fromLabel });
      return undefined;
    }
    if (resolved.missingRequired === true || typeof resolved.path !== "string") {
      failures.push({
        code: "missing_dependency",
        package: name,
        from: fromLabel,
        reason: "required dependency could not be resolved in installed node_modules",
      });
      return undefined;
    }
    let realPath;
    try {
      realPath = realpathSync(resolved.path);
    } catch {
      realPath = resolved.path;
    }
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(realPath, "utf8"));
    } catch {
      failures.push({
        code: "invalid_manifest",
        package: name,
        from: fromLabel,
        reason: "dependency package.json is not valid JSON",
      });
      return undefined;
    }
    const pkgName = String(pkg.name ?? name);
    const pkgVersion = String(pkg.version ?? "0.0.0");
    const id = `${pkgName}@${pkgVersion}`;
    let node = nodes.get(id);
    if (node === undefined) {
      node = {
        id,
        name: pkgName,
        version: pkgVersion,
        license: licenseText(pkg),
        workspace: false,
        dir: path.dirname(realPath),
        optional,
        from: fromLabel,
      };
      nodes.set(id, node);
      edges.set(id, new Set());
      const deps = Object.keys(pkg.dependencies ?? {});
      const optionalDeps = Object.keys(pkg.optionalDependencies ?? {});
      for (const depName of deps) {
        const depId = visit(depName, node.dir, id, optionalDeps.includes(depName));
        if (depId !== undefined) edges.get(id).add(depId);
      }
      for (const depName of optionalDeps) {
        if (!deps.includes(depName)) {
          const depId = visit(depName, node.dir, id, true);
          if (depId !== undefined) edges.get(id).add(depId);
        }
      }
    } else if (optional) {
      node.optional = true;
    }
    return id;
  }

  for (const dir of workspaceDirs) {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    const wsId = ensureWorkspace(pkg.name);
    if (wsId === undefined) {
      failures.push({
        code: "unknown_workspace_package",
        package: String(pkg.name ?? "?"),
        from: path.relative(root, dir).replaceAll("\\", "/"),
        reason: "workspace package not discovered",
      });
      continue;
    }
    const label = `${pkg.name}@${pkg.version}`;
    const optionalDeps = Object.keys(pkg.optionalDependencies ?? {});
    for (const depName of Object.keys(pkg.dependencies ?? {})) {
      const depId = visit(depName, dir, label, optionalDeps.includes(depName));
      if (depId !== undefined) edges.get(wsId).add(depId);
    }
    for (const depName of optionalDeps) {
      if (!(depName in (pkg.dependencies ?? {}))) {
        const depId = visit(depName, dir, label, true);
        if (depId !== undefined) edges.get(wsId).add(depId);
      }
    }
  }

  skippedOptional.sort((a, b) =>
    a.name === b.name
      ? compareCodePoints(a.from, b.from)
      : compareCodePoints(a.name, b.name),
  );
  failures.sort((a, b) =>
    compareCodePoints(
      `${a.package}|${a.code}`,
      `${b.package}|${b.code}`,
    ),
  );

  return { nodes, edges, skippedOptional, failures, workspaceByName };
}
