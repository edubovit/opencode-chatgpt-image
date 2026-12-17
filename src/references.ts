import { realpath } from "node:fs/promises";
import { basename, dirname, join, parse, relative, resolve } from "node:path";
import { parseAttachment, readAttachment, type AttachmentMessages } from "./attachments.ts";
import { waitFor } from "./cancellation.ts";
import { nativePath, readReferenceFile, resolveReferencePath, within } from "./files.ts";
import { readRemoteReference, referenceURL } from "./remote-reference.ts";

export type Reference =
  | NonNullable<ReturnType<typeof parseAttachment>>
  | {
      readonly kind: "file";
      readonly path: string;
      readonly directory: string;
      readonly external: boolean;
      readonly externalResources: string[];
      readonly resources: string[];
    }
  | { readonly kind: "https"; readonly url: string };

type Authorize = (action: string, resources: string[], save?: string[]) => Promise<void>;

const slash = (path: string) => path.replaceAll("\\", "/");
const lexicalPath = (directory: string, source: string) => resolve(directory, nativePath(source));
const parentGlob = (path: string) => slash(join(dirname(path), "*"));
const literal = (resource: string) => !/[*?]/.test(resource);

export function fileResources(directory: string, worktree: string, root: string, source: string, path: string): string[] {
  const hasWorktree = worktree !== parse(worktree).root;
  const resource = (base: string, target: string) => {
    if (within(base, target) || (hasWorktree && within(worktree, target))) return slash(relative(base, target) || ".");
    return slash(target);
  };
  const lexical = lexicalPath(directory, source);
  return [...new Set([resource(directory, lexical), resource(root, path), slash(lexical), slash(path)])];
}

export function fileSave(paths: string[]): string[] {
  return paths.map(slash).filter(literal);
}

export async function prepareReference(
  directory: string,
  source: string,
  allowExternalReferences: boolean,
  worktree = directory,
  root?: string,
): Promise<Reference> {
  const attachment = parseAttachment(source);
  if (attachment) return attachment;
  if (/^[a-z][a-z0-9+.-]*:/i.test(source.trim()) && !/^[a-z]:[/\\]/i.test(source)) {
    return { kind: "https", url: referenceURL(source).href };
  }
  root ??= await realpath(directory);
  const path = await resolveReferencePath(directory, source, allowExternalReferences, root);
  const lexical = lexicalPath(directory, source);
  const external = !within(root, path);
  const externalResources = new Set<string>();
  if (!within(directory, lexical) && !within(root, lexical)) externalResources.add(parentGlob(lexical));
  if (external) externalResources.add(parentGlob(path));
  return {
    kind: "file", path, directory: root, external, externalResources: [...externalResources],
    resources: fileResources(directory, worktree, root, source, path),
  };
}

export async function readReference(
  reference: Reference,
  signal: AbortSignal,
  limit: number,
  authorize: Authorize,
  attachments?: () => Promise<AttachmentMessages>,
): Promise<{ bytes: Buffer; mime: string; name: string }> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Reference image byte limit must be a positive safe integer");
  if (reference.kind === "https") {
    return readRemoteReference(reference.url, signal, limit, url => authorize("webfetch", [url], literal(url) ? [url] : []));
  }
  if (reference.kind === "attachment") {
    await waitFor(signal, () => authorize("read", [reference.handle]));
    if (!attachments) throw new Error("Session attachment access is unavailable.");
    let messages: AttachmentMessages;
    try { messages = await waitFor(signal, attachments); }
    catch {
      signal.throwIfAborted();
      throw new Error("Could not load session attachments. No image request was made.");
    }
    signal.throwIfAborted();
    return readAttachment(reference, messages, limit);
  }

  signal.throwIfAborted();
  const readSave = fileSave([reference.path]);
  if (reference.externalResources.length) {
    const directorySave = reference.external && readSave.length ? [parentGlob(reference.path)] : [];
    await waitFor(signal, () => authorize("external_directory", reference.externalResources, directorySave));
  }
  await waitFor(signal, () => authorize("read", reference.resources, readSave));
  const current = await resolveReferencePath(reference.directory, reference.path, reference.external);
  if (current !== reference.path) throw new Error("Reference image path changed after permission approval");
  const image = await readReferenceFile(current, signal, limit, current);
  return { ...image, name: basename(current) };
}
