import { AwsClient } from 'aws4fetch';

// File storage in a private Cloudflare R2 bucket, through R2's S3 address.
// The API never streams file bytes: it hands the browser a link that works
// for a few minutes (plan R10) after checking who is asking. Links cannot be
// revoked one by one, so they are short and made per request.

export const LINK_SECONDS = 5 * 60;

export interface Storage {
  /** A link the browser can PUT the file to, for LINK_SECONDS. */
  uploadUrl(key: string, contentType: string): Promise<string>;
  /** A link the browser can download from, for LINK_SECONDS; the file saves under `name`. */
  downloadUrl(key: string, name: string): Promise<string>;
  /** Size and first bytes of what was uploaded, or null when nothing is there. */
  inspect(key: string, headBytes: number): Promise<{ size: number; head: Uint8Array } | null>;
  remove(key: string): Promise<void>;
}

export interface R2Settings {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export class R2Storage implements Storage {
  private readonly client: AwsClient;
  private readonly base: string;

  constructor(s: R2Settings) {
    this.client = new AwsClient({
      accessKeyId: s.accessKeyId,
      secretAccessKey: s.secretAccessKey,
      service: 's3',
      region: 'auto',
    });
    this.base = `https://${s.accountId}.r2.cloudflarestorage.com/${s.bucket}`;
  }

  private target(key: string) {
    return `${this.base}/${key.split('/').map(encodeURIComponent).join('/')}`;
  }

  private async presign(method: 'GET' | 'PUT', url: string, headers: Record<string, string> = {}) {
    const u = new URL(url);
    u.searchParams.set('X-Amz-Expires', String(LINK_SECONDS));
    const signed = await this.client.sign(u.toString(), { method, headers, aws: { signQuery: true } });
    return signed.url;
  }

  uploadUrl(key: string, contentType: string) {
    return this.presign('PUT', this.target(key), { 'Content-Type': contentType });
  }

  downloadUrl(key: string, name: string) {
    const u = new URL(this.target(key));
    u.searchParams.set('response-content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    return this.presign('GET', u.toString());
  }

  async inspect(key: string, headBytes: number) {
    const res = await this.client.fetch(this.target(key), { headers: { Range: `bytes=0-${headBytes - 1}` } });
    if (res.status === 404) return null;
    if (!res.ok && res.status !== 206) throw new Error(`storage ${res.status}`);
    const range = res.headers.get('content-range'); // bytes 0-99/12345
    const total = range ? Number(range.split('/')[1]) : Number(res.headers.get('content-length'));
    return { size: total, head: new Uint8Array(await res.arrayBuffer()) };
  }

  async remove(key: string) {
    await this.client.fetch(this.target(key), { method: 'DELETE' });
  }
}
