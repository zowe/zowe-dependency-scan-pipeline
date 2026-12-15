/*
* This program and the accompanying materials are made available under the terms of the *
* Eclipse Public License v2.0 which accompanies this distribution, and is available at *
* https://www.eclipse.org/legal/epl-v20.html                                      *
*                                                                                 *
* SPDX-License-Identifier: EPL-2.0                                                *
*                                                                                 *
* Copyright Contributors to the Zowe Project.                                     *
*                                                                                 *
*/

import * as spawn from "cross-spawn";
import * as fs from "fs";
import { globSync } from "fs";
import { injectable, inject } from "inversify";
import * as path from "path";
import "reflect-metadata";
import * as YAML from "yaml";
import { Constants } from "../../constants/Constants";
import { TYPES } from "../../constants/Types";
import { Logger } from "../../utils/Logger";
import { Utilities } from "../../utils/Utilities";
import { IAction } from "../IAction";

type PackageManager = "pnpm" | "npm";

interface WorkspaceMember {
    name: string;
    version: string;
    absolutePath: string;
    isPrivate: boolean;
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/**
 * ORT models npm/pnpm workspace members as first-party "projects", not "packages" - so a workspace member that's a
 * real, published, production dependency of a sibling (e.g. an API package consumed by a VS Code extension in the
 * same monorepo) is excluded from packages/notices/SBOM entirely, since those are built from "packages" only.
 *
 * Rather than patching that after the fact per-report (which only fixed one report and not the SBOM/packages view),
 * this rewrites the checkout *before* ORT's analyzer ever runs: any non-private workspace member that's a direct
 * production dependency of a sibling has its directory excluded from the workspace declaration, every "workspace:"
 * (or otherwise local) reference to it is rewritten to its own real, published version, and the lockfile is
 * regenerated - so ORT's analyzer resolves it as a genuine external registry package everywhere, the same way
 * pnpm/npm's own publish tooling converts workspace-protocol ranges to real ones at publish time.
 */
@injectable()
export class WorkspaceExternalizeAction implements IAction {

    @inject(TYPES.Logger) private readonly log: Logger;
    public async run(): Promise<boolean> {
        // The lockfile commands are synchronous, so a queue cannot run these projects concurrently.
        for (const projectDir of Utilities.getSubDirs(Constants.CLONE_DIR)) {
            this.externalizeProject(projectDir);
        }
        return true;
    }

    private externalizeProject(projectDir: string): void {
        const debugTag = `[workspace-externalize] ${projectDir}`;
        const absDir = path.join(Constants.CLONE_DIR, projectDir);

        const pnpmYamlPath = path.join(absDir, "pnpm-workspace.yaml");
        const rootPkgJsonPath = path.join(absDir, "package.json");

        let manager: PackageManager | null = null;
        let rootPkgJson: any = null;
        let pnpmWorkspaceYaml: any = null;

        try {
            if (fs.existsSync(pnpmYamlPath)) {
                manager = "pnpm";
                pnpmWorkspaceYaml = YAML.parse(fs.readFileSync(pnpmYamlPath, "utf-8")) ?? {};
            } else if (fs.existsSync(rootPkgJsonPath)) {
                rootPkgJson = JSON.parse(fs.readFileSync(rootPkgJsonPath, "utf-8"));
                if (rootPkgJson.workspaces) {
                    manager = "npm";
                }
            }
        } catch (e) {
            throw new Error(`${debugTag}: failed to parse workspace configuration: ${e}`);
        }

        if (!manager) {
            return;
        }

        try {
            const members = WorkspaceExternalizeAction.listWorkspaceMembers(manager, absDir, rootPkgJson, pnpmWorkspaceYaml);
            if (members.length === 0) {
                return;
            }

            const rootPkgJsonPath = path.join(absDir, "package.json");
            const allPkgJsonPaths = [rootPkgJsonPath, ...members.map((m) => path.join(m.absolutePath, "package.json"))];
            const pkgJsonCache = new Map<string, any>();
            allPkgJsonPaths.forEach((p) => pkgJsonCache.set(p, JSON.parse(fs.readFileSync(p, "utf-8"))));

            const memberNames = new Set(members.map((m) => m.name));
            const consumersOf = new Map<string, number>();
            members.forEach((member) => {
                const pkg = pkgJsonCache.get(path.join(member.absolutePath, "package.json"));
                Object.keys(pkg.dependencies ?? {}).forEach((depName) => {
                    if (depName !== member.name && memberNames.has(depName)) {
                        consumersOf.set(depName, (consumersOf.get(depName) ?? 0) + 1);
                    }
                });
            });

            const toExternalize = members.filter((m) => !m.isPrivate && (consumersOf.get(m.name) ?? 0) > 0);
            console.log(`${debugTag}: ${members.length} ${manager} workspace subproject(s), ${toExternalize.length} to externalize: ${toExternalize.map((m) => m.name).join(", ") || "(none)"}`);

            if (toExternalize.length === 0) {
                return;
            }

            const memberPathToName = new Map<string, string>();
            members.forEach((m) => memberPathToName.set(path.join(m.absolutePath, "package.json"), m.name));

            const dirtyPkgJsonPaths = new Set<string>();
            toExternalize.forEach((sibling) => {
                allPkgJsonPaths.forEach((pkgJsonPath) => {
                    const pkg = pkgJsonCache.get(pkgJsonPath);
                    DEPENDENCY_FIELDS.forEach((field) => {
                        if (pkg[field] && Object.prototype.hasOwnProperty.call(pkg[field], sibling.name)) {
                            pkg[field][sibling.name] = sibling.version;
                            dirtyPkgJsonPaths.add(pkgJsonPath);
                        }
                    });
                });
            });

            const excludePatterns = toExternalize.map((sibling) =>
                "!" + path.relative(absDir, sibling.absolutePath).split(path.sep).join("/"));

            if (manager === "pnpm") {
                pnpmWorkspaceYaml.packages = [...(pnpmWorkspaceYaml.packages ?? []), ...excludePatterns];
                fs.writeFileSync(pnpmYamlPath, YAML.stringify(pnpmWorkspaceYaml));
            } else {
                const rootPkg = pkgJsonCache.get(rootPkgJsonPath);
                const ws = rootPkg.workspaces;
                (Array.isArray(ws) ? ws : ws.packages).push(...excludePatterns);
                dirtyPkgJsonPaths.add(rootPkgJsonPath);
            }

            dirtyPkgJsonPaths.forEach((p) => {
                fs.writeFileSync(p, JSON.stringify(pkgJsonCache.get(p), null, 2) + "\n");
            });

            if (manager === "npm") {
                const lockfilePath = path.join(absDir, "package-lock.json");
                if (fs.existsSync(lockfilePath)) {
                    try {
                        const lock = JSON.parse(fs.readFileSync(lockfilePath, "utf-8"));
                        toExternalize.forEach((sibling) => {
                            const relPath = path.relative(absDir, sibling.absolutePath).split(path.sep).join("/");
                            delete lock.packages?.[relPath];
                            delete lock.packages?.[`node_modules/${sibling.name}`];
                            delete lock.dependencies?.[sibling.name];
                        });
                        fs.writeFileSync(lockfilePath, JSON.stringify(lock, null, 2) + "\n");
                    } catch (e) {
                        throw new Error(`failed to clean workspace entries from package-lock.json: ${e}`);
                    }
                }
            }

            // The --filter'd regen below keeps importers it doesn't touch, and pnpm 11.28+ rejects a stale one under
            // ORT's --frozen-lockfile install - so remove them first, and let the regen rewrite the lockfile format.
            if (manager === "pnpm") {
                const lockfilePath = path.join(absDir, "pnpm-lock.yaml");
                if (fs.existsSync(lockfilePath)) {
                    try {
                        const lock = YAML.parseDocument(fs.readFileSync(lockfilePath, "utf-8"));
                        // parseDocument doesn't throw on syntax errors - it collects them on the document
                        if (lock.errors.length > 0) {
                            throw lock.errors[0];
                        }
                        toExternalize.forEach((sibling) => {
                            const relPath = path.relative(absDir, sibling.absolutePath).split(path.sep).join("/");
                            lock.deleteIn(["importers", relPath]);
                        });
                        fs.writeFileSync(lockfilePath, lock.toString());
                    } catch (e) {
                        throw new Error(`failed to clean workspace importers from pnpm-lock.yaml: ${e}`);
                    }
                }
            }

            // Hide each externalized member's package.json so ORT's workspace detection - which scans the
            // checkout for package.json files rather than trusting the workspaces declaration alone - finds
            // nothing there to analyze as a standalone first-party Project (which would exclude it from packages)
            toExternalize.forEach((sibling) => {
                const memberPkgJson = path.join(sibling.absolutePath, "package.json");
                if (fs.existsSync(memberPkgJson)) {
                    fs.renameSync(memberPkgJson, path.join(sibling.absolutePath, "package.json.externalized"));
                }
            });

            // Scope the regen to just the workspace members whose dependency spec actually changed, rather than
            // the whole workspace - both pnpm's `--filter` and npm's `--workspace` limit resolution/rewriting to
            // that subset (verified: an unrelated third project's lockfile section came back byte-identical).
            // "--filter ." (pnpm only) covers the rare case where the root package.json itself was a consumer.
            const affectedMemberNames = [...dirtyPkgJsonPaths]
                .map((p) => memberPathToName.get(p))
                .filter((name): name is string => name != null);

            const lockfileCmd = manager === "pnpm"
                ? {
                    cmd: "pnpm",
                    args: ["install", ...affectedMemberNames.flatMap((n) => ["--filter", n]), "--filter", ".",
                        "--lockfile-only", "--no-frozen-lockfile", "--ignore-scripts"],
                }
                : {
                    cmd: "npm",
                    args: ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
                };

            console.log(`${debugTag}: regenerating lockfile via '${lockfileCmd.cmd} ${lockfileCmd.args.join(" ")}'`);
            const result = spawn.sync(lockfileCmd.cmd, lockfileCmd.args, { cwd: absDir, env: process.env, shell: true });
            if (result.error) {
                throw result.error;
            }
            this.log.logOutputSync(result, projectDir, "workspace_externalize");

            if (result.status !== 0) {
                throw new Error(`'${lockfileCmd.cmd} ${lockfileCmd.args.join(" ")}' exited with code ${result.status}. See build/logs/workspace_externalize for details.`);
            }
            console.log(`${debugTag}: externalized ${toExternalize.map((m) => `${m.name}@${m.version}`).join(", ")}`);

        } catch (error) {
            throw new Error(`${debugTag}: failed to externalize workspace members: ${error}`);
        }
    }

    private static listWorkspaceMembers(
        manager: PackageManager,
        absDir: string,
        rootPkgJson: any,
        pnpmWorkspaceYaml: any
    ): WorkspaceMember[] {
        const raw = manager === "pnpm" ? pnpmWorkspaceYaml?.packages : rootPkgJson?.workspaces;
        const patterns: string[] = Array.isArray(raw) ? raw : (raw?.packages ?? []);
        const globPatterns = patterns
            .filter((p) => p && !p.startsWith("!"))
            .map((p) => path.posix.join(p, "package.json"));

        return globSync(globPatterns, { cwd: absDir })
            .filter((rel) => path.dirname(rel) !== ".")
            .map((rel) => {
                const fullPath = path.join(absDir, rel);
                const pkg = JSON.parse(fs.readFileSync(fullPath, "utf-8"));
                return pkg.name ? {
                    name: pkg.name,
                    version: pkg.version || "0.0.0",
                    absolutePath: path.dirname(fullPath),
                    isPrivate: pkg.private === true,
                } : null;
            })
            .filter((m): m is WorkspaceMember => m != null);
    }
}
