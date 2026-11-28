import { and, eq, gte } from "drizzle-orm";
import { casePhotosTable, db, pendingPhotoUploadsTable, type CasePhotoData } from "@workspace/db";
import { ObjectStorageService } from "./objectStorage";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
const storage = new ObjectStorageService();

export class PhotoClaimError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** Attaches a fresh upload owned by this user to a case, checking its real type and size first. */
export async function claimCasePhoto(tx: Transaction, photo: CasePhotoData, caseId: string, userId: string): Promise<void> {
  const [pending] = await tx.select().from(pendingPhotoUploadsTable)
    .where(and(eq(pendingPhotoUploadsTable.objectPath, photo.objectPath), eq(pendingPhotoUploadsTable.userId, userId), gte(pendingPhotoUploadsTable.expiresAt, new Date()))).for("update");
  if (!pending || pending.contentType !== photo.contentType) {
    throw new PhotoClaimError(400, "This photo upload is expired or already used. Select the photo again.");
  }
  const file = await storage.getObjectEntityFile(photo.objectPath);
  const [metadata] = await file.getMetadata();
  const size = Number(metadata.size);
  if (metadata.contentType !== photo.contentType || size < 1 || size > 25 * 1024 * 1024 || !Number.isFinite(size)) {
    throw new PhotoClaimError(400, "Choose a JPEG, PNG, or WebP image under 25 MB.");
  }
  const [header] = await file.download({ start: 0, end: 11 });
  const valid = photo.contentType === "image/jpeg" ? header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff
    : photo.contentType === "image/png" ? header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP";
  if (!valid) throw new PhotoClaimError(400, "The file content does not match the selected image type.");
  await tx.insert(casePhotosTable).values({ objectPath: photo.objectPath, caseId, userId });
  await storage.trySetObjectEntityAclPolicy(photo.objectPath, { owner: userId, visibility: "private" });
  await tx.delete(pendingPhotoUploadsTable).where(eq(pendingPhotoUploadsTable.objectPath, photo.objectPath));
}
