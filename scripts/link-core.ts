#!/usr/bin/env bun
/**
 * Links a local OMP checkout's coding-agent package for typechecking.
 *
 * Usage: OMP_CORE=/path/to/oh-my-pi bun run link:core
 * Only `node_modules/@oh-my-pi/pi-coding-agent` is replaced (a symlink); no
 * core files are modified.
 */

import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const coreRoot = process.env.OMP_CORE;
if (!coreRoot) {
	console.error("OMP_CORE is not set. Usage: OMP_CORE=/path/to/oh-my-pi bun run link:core");
	process.exit(1);
}
const packageDir = join(coreRoot, "packages/coding-agent");
if (!existsSync(join(packageDir, "src/task/runtime/types.ts"))) {
	console.error(
		`${packageDir} does not contain src/task/runtime/types.ts. ` +
			"Point OMP_CORE at a checkout of the feat/external-task-runtime core API.",
	);
	process.exit(1);
}
const target = join(root, "node_modules/@oh-my-pi/pi-coding-agent");
mkdirSync(dirname(target), { recursive: true });
if (existsSync(target) || isSymlink(target)) {
	if (!isSymlink(target)) {
		console.error(`${target} exists and is not a symlink; refusing to replace it.`);
		process.exit(1);
	}
	rmSync(target);
}
symlinkSync(packageDir, target, "dir");
console.log(`Linked ${target} -> ${packageDir}`);

function isSymlink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}
