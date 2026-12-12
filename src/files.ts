import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath, stat, unlink, type FileHandle } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { referenceMime } from "./raster.ts";

const referenceLimit = 10 * 1024 * 1024;
const pendingOutputs = new Set<string>();

export function within(directory: string, path: string): boolean {
  const difference = relative(directory, path);
  return difference !== ".." && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}

function assertWithin(directory: string, path: string): void {
  if (!within(directory, path)) throw new Error(`Path must stay within the session directory: ${path}`);
}

export function nativePath(input: string): string {
  return input.replace(/[/\\]/g, sep);
}

function validateInput(input: string): string {
  if (!input.trim()) throw new Error("Image path must not be empty");
  if (input.includes("\0")) throw new Error("Image path must not contain NUL characters");
  if (/^~(?:[/\\]|$)/.test(input)) throw new Error("Home shorthand is not supported. Use an absolute path or a path relative to the session Location.");
  if (/^[/\\]{2}[?.][/\\]/.test(input) || /^[a-z]:(?![/\\])/i.test(input)) {
    throw new Error(`Unsupported image path: ${input}`);
  }
  const path = nativePath(input);
  for (const part of path.slice(parse(path).root.length).split(sep)) {
    if (!part || part === "." || part === "..") continue;
    if (/[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:[ .]|$)/i.test(part)) {
      throw new Error(`Unsupported image filename: ${part}`);
    }
  }
  return path;
}

async function existing(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function sessionPath(directory: string, input: string, root?: string, allowExternalReferences = false) {
  const base = resolve(directory);
  const path = resolve(base, validateInput(input));
  root ??= await realpath(base);
  if (!(await stat(root)).isDirectory()) throw new Error(`Session directory is not a directory: ${directory}`);
  if (!allowExternalReferences && !within(base, path)) assertWithin(root, path);
  return { base, root, path };
}

export async function resolveOutputPath(directory: string, input: string, format = "png", root?: string): Promise<string> {
  const { base, root: canonicalRoot, path } = await sessionPath(directory, input, root);
  const extensions = format === "jpeg" ? [".jpg", ".jpeg"] : [`.${format}`];
  if (!extensions.includes(extname(path).toLowerCase())) throw new Error(`Output path must end in ${extensions.join(" or ")}: ${input}`);
  let ancestor = dirname(path);
  while (!(await existing(ancestor))) ancestor = dirname(ancestor);
  // Only initial preflight supplies a root. Reservations and writes resolve it afresh.
  const knownRoot = root !== undefined && (ancestor === base || ancestor === root);
  const canonical = knownRoot ? root : await realpath(ancestor);
  assertWithin(canonicalRoot, canonical);
  if (!knownRoot && !(await stat(canonical)).isDirectory()) throw new Error(`Output parent is not a directory: ${ancestor}`);
  const target = join(canonical, relative(ancestor, path));
  assertWithin(canonicalRoot, target);
  if (await existing(target)) throw new Error(`Output already exists; choose a different path: ${target}`);
  return target;
}

// Claim the entire batch before awaiting the final preflight. Exclusive writes still protect against other processes.
export async function reserveOutputs(directory: string, requested: readonly string[], approved: readonly string[], format = "png") {
  for (const pending of pendingOutputs) {
    if (approved.some(path => within(pending, path) || within(path, pending))) {
      throw new Error("Image generation for a conflicting output is already in progress. No new request was submitted.");
    }
  }
  for (const path of approved) pendingOutputs.add(path);
  const release = () => {
    for (const path of approved) pendingOutputs.delete(path);
  };
  try {
    const current = await Promise.all(requested.map(path => resolveOutputPath(directory, path, format)));
    if (current.some((path, i) => path !== approved[i])) {
      throw new Error("Output path changed after approval. No image request was submitted.");
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export async function resolveReferencePath(directory: string, input: string, allowExternalReferences = false, root?: string): Promise<string> {
  if (/^[/\\]{2}/.test(input)) throw new Error("Network reference paths are not supported");
  const { root: canonicalRoot, path } = await sessionPath(directory, input, root, allowExternalReferences);
  const canonical = await realpath(path);
  if (!allowExternalReferences) assertWithin(canonicalRoot, canonical);
  if (!(await stat(canonical)).isFile()) throw new Error(`Reference image must be a regular file: ${path}`);
  return canonical;
}

async function readReferenceBytes(file: FileHandle, path: string, size: bigint, limit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const tooLarge = () => new Error(`Reference image exceeds the ${limit / 1024 / 1024} MiB limit: ${path}`);
  if (size > limit) throw tooLarge();
  // Leave one byte for detecting growth, so an unchanged file needs only one allocation.
  let buffer = Buffer.allocUnsafe(Number(size) + 1);
  let length = 0;
  while (true) {
    const { bytesRead } = await file.read(buffer, length, Math.min(256 * 1024, buffer.length - length));
    signal.throwIfAborted();
    if (bytesRead === 0) break;
    length += bytesRead;
    if (length > limit) throw tooLarge();
    if (length === buffer.length) {
      const expanded = Buffer.allocUnsafe(Math.min(limit + 1, Math.max(64 * 1024, length * 2)));
      buffer.copy(expanded);
      buffer = expanded;
    }
  }
  if ((await file.stat()).size > limit) throw tooLarge();
  signal.throwIfAborted();
  return buffer.subarray(0, length);
}

export async function readReferenceFile(path: string, signal: AbortSignal, limit = referenceLimit, expectedCanonical?: string): Promise<{ bytes: Buffer; mime: string }> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Reference image byte limit must be a positive safe integer");
  const before = await lstat(path, { bigint: true });
  if (!before.isFile()) throw new Error(`Reference image must be a regular file: ${path}`);
  const canonical = await realpath(path);
  if (expectedCanonical !== undefined && canonical !== expectedCanonical) throw new Error("Reference image path changed after permission approval");
  signal.throwIfAborted();
  const file = await open(path, "r");
  try {
    const info = await file.stat({ bigint: true });
    signal.throwIfAborted();
    if (!info.isFile()) throw new Error(`Reference image must be a regular file: ${path}`);
    if (info.dev !== before.dev || info.ino !== before.ino) throw new Error(`Reference image changed before it could be read: ${path}`);
    if (await realpath(path) !== canonical) throw new Error("Reference image path changed before it could be read");
    const bytes = await readReferenceBytes(file, path, info.size, limit, signal);
    const type = referenceMime(bytes);
    if (!type) throw new Error(`Reference image must be a valid PNG, JPEG, or WebP image: ${path}`);
    return { bytes, mime: type };
  } finally {
    await file.close();
  }
}

export async function writeImage(directory: string, path: string, bytes: Buffer, signal: AbortSignal, format = "png"): Promise<void> {
  signal.throwIfAborted();
  const resolved = await resolveOutputPath(directory, path, format);
  if (resolved !== resolve(directory, path)) throw new Error("Output path changed after approval. Do not automatically retry generation.");
  signal.throwIfAborted();
  await mkdir(dirname(resolved), { recursive: true });
  signal.throwIfAborted();
  const target = await resolveOutputPath(directory, resolved, format);
  if (target !== resolved) throw new Error("Output path changed after approval. Do not automatically retry generation.");
  signal.throwIfAborted();
  const file = await open(target, "wx");
  let identity: BigIntStats | undefined;
  let failed = true;
  try {
    identity = await file.stat({ bigint: true });
    signal.throwIfAborted();
    await file.writeFile(bytes, { signal });
    signal.throwIfAborted();
    failed = false;
  } finally {
    try {
      await file.close();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (failed && identity) {
        const current = await existing(target);
        if (current?.isFile() && current.dev === identity.dev && current.ino === identity.ino) {
          try {
            await unlink(target);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      }
    }
  }
}
