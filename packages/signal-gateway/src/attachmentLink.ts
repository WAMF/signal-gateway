/** `failed`: no answer, a refusal or a bad answer. The gateway then writes the file as `attachment-failed`. */
export type UploadResult = {
  /** The backend ref of the stored file. */
  fileRef: string;
} | "failed";

/**
 * The gateway's upload surface to the backend's file store. `fileRef` is the backend's own ref to the stored file; the gateway only
 * passes it on in `IngestAttachment`. The calls are outbound. The backend never calls the gateway.
 */
export interface AttachmentUploadLink {
  /** Upload the bytes of one file. Resolves with the ref of the stored file, or `failed`. */
  upload(bytes: Uint8Array, contentType: string): Promise<UploadResult>;
}
