import express from "express";

export interface UploadedFile {
  mimetype: string;
  data: Buffer;
}

export type UploadRequest = express.Request & { uploadedFile?: UploadedFile };

const FORM_OVERHEAD_BYTES = 1024 * 1024;

// Reads one file from the "file" field of a multipart form into req.uploadedFile, using Node's own form parser.
export function receiveFile(maxBytes: number): express.RequestHandler {
  return async (req: UploadRequest, res, next) => {
    const contentType = req.headers["content-type"] || "";
    if (!/^multipart\/form-data\b/i.test(contentType)) return next();
    const tooLarge = () => { res.status(413).set("Connection", "close").send("File size limit has been reached"); };
    try {
      const body = await readBody(req, maxBytes + FORM_OVERHEAD_BYTES);
      if (!body) return tooLarge();
      const file = (await new Response(new Uint8Array(body), { headers: { "Content-Type": contentType } }).formData()).get("file");
      if (file instanceof File) {
        if (file.size > maxBytes) return tooLarge();
        req.uploadedFile = { mimetype: file.type, data: Buffer.from(await file.arrayBuffer()) };
      }
    } catch {
      res.status(400).json({ errors: ["The upload could not be read"] });
      return;
    }
    next();
  };
}

// null once the body passes the limit. The rest is left unread, and the socket stays open for the reply.
function readBody(req: express.Request, limit: number): Promise<Buffer | null> {
  if (Number(req.headers["content-length"]) > limit) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.pause();
        resolve(null);
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("close", () => reject(new Error("Upload was cut off")));
  });
}
