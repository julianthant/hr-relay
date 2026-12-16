import type { BigIntStats } from "node:fs";
import { sameDirectory, type DirectoryIdentity } from "../file-identity.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import type { AuthorityImageOwner } from "./readonly-authority-snapshot.js";

type OwnerImage = NonNullable<ReturnType<AuthorityImageOwner["writeCommittedImage"]>>;
type Background = Parameters<AuthorityImageOwner["writeCommittedImage"]>[2];
type DraftSnapshot = Readonly<{ path: string; assertUnchanged: () => void; dispose: () => void }>;
type OwnerImageDraft = Readonly<{
  snapshot: DraftSnapshot;
  sources: readonly Readonly<{ suffix: string; stats: BigIntStats | undefined }>[];
  fileIdentity: () => DirectoryIdentity;
  holdOwnerImage: (identity: DirectoryIdentity) => void;
}>;

export function disposeFailedCopy(snapshot: DraftSnapshot, error: unknown): never {
  try { snapshot.dispose(); }
  catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { snapshot }); }
  throw error;
}

function requestOwnerImage({ snapshot, sources, fileIdentity }: OwnerImageDraft, owner: AuthorityImageOwner, background?: Background) {
  const before = fileIdentity();
  const companions = sources.filter(({ suffix }) => suffix === "-wal" || suffix === "-shm").flatMap(({ stats }) => stats === undefined ? [] : [stats]);
  return { before, image: owner.writeCommittedImage(snapshot.path, companions, background) };
}

function unchangedOwnerImage({ before, image }: ReturnType<typeof requestOwnerImage>, { fileIdentity }: OwnerImageDraft): OwnerImage | undefined {
  return image !== undefined && sameDirectory(before, image.identity) && sameDirectory(fileIdentity(), image.identity) ? image : undefined;
}

function adoptOwnerImage({ snapshot, holdOwnerImage }: OwnerImageDraft, image: OwnerImage | undefined) {
  if (image === undefined) {
    snapshot.dispose();
    return undefined;
  }
  holdOwnerImage(image.identity);
  return Object.freeze({ ...snapshot, startupProof: image.startupProof, startupRows: image.startupRows });
}

const ownerImageFailure = (cause: unknown) => new Error("authority-readonly-owner-image-failed", { cause });

function writeOwnerImage(draft: OwnerImageDraft, owner: AuthorityImageOwner): OwnerImage | undefined {
  try { return unchangedOwnerImage(requestOwnerImage(draft, owner), draft); }
  catch (error) { throw ownerImageFailure(error); }
}

async function writeOwnerImageInBackground(draft: OwnerImageDraft, owner: AuthorityImageOwner, background: Background): Promise<OwnerImage | undefined> {
  try {
    const request = requestOwnerImage(draft, owner, background);
    await request.image?.copied;
    return unchangedOwnerImage(request, draft);
  } catch (error) { throw ownerImageFailure(error); }
}

export function copyOwnerImage(draft: OwnerImageDraft, owner: AuthorityImageOwner) {
  try { return adoptOwnerImage(draft, writeOwnerImage(draft, owner)); }
  catch (error) { return disposeFailedCopy(draft.snapshot, error); }
}

export async function copyOwnerImageInBackground(draft: OwnerImageDraft, owner: AuthorityImageOwner, signal: AbortSignal | undefined) {
  try { return adoptOwnerImage(draft, await writeOwnerImageInBackground(draft, owner, { signal })); }
  catch (error) { return disposeFailedCopy(draft.snapshot, error); }
}
