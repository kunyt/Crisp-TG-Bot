/** Optional EasyImages upload, used to forward operator images to Crisp. */

export class ImageUploadError extends Error {
  override name = "ImageUploadError";
}

/** Raw file bytes (backed by a regular ArrayBuffer, as Blob requires). */
export type Bytes = Uint8Array<ArrayBuffer>;

export interface ImageUploader {
  upload(data: Bytes, filename: string, mime: string): Promise<string>;
}

export class EasyImagesUploader implements ImageUploader {
  constructor(
    private readonly apiUrl: string,
    private readonly apiToken: string,
  ) {}

  async upload(data: Bytes, filename: string, mime: string): Promise<string> {
    const form = new FormData();
    form.append("image", new Blob([data], { type: mime }), filename);
    form.append("token", this.apiToken);
    let body: { result?: string; url?: string; message?: string };
    let status: number;
    try {
      const resp = await fetch(this.apiUrl, { method: "POST", body: form, signal: AbortSignal.timeout(30_000) });
      status = resp.status;
      body = (await resp.json()) as typeof body;
    } catch (err) {
      throw new ImageUploadError(`图床请求失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (status >= 400 || body.result !== "success" || !body.url) {
      throw new ImageUploadError(`图床返回错误：${body.message ?? JSON.stringify(body)}`);
    }
    return body.url;
  }
}
