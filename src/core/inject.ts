import { Transform, type TransformCallback } from "node:stream";

const HEAD = /<head(\s[^>]*)?>/i;
/** Give up looking for <head> after this many bytes and append at the end instead. */
const SCAN_LIMIT = 64 * 1024;

/**
 * Inserts `snippet` right after the opening <head> tag of a streamed HTML
 * response without buffering the body: Next streams its HTML, and holding it
 * back would delay first paint.
 */
export class HtmlInjector extends Transform {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private injected = false;
  private passthrough = false;

  constructor(private readonly snippet: string) {
    super();
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    if (this.passthrough) {
      done(null, chunk);
      return;
    }
    this.pending.push(chunk);
    this.pendingBytes += chunk.length;
    const buf = Buffer.concat(this.pending);
    // latin1 keeps one char per byte, so regex offsets are byte offsets.
    const match = HEAD.exec(buf.toString("latin1"));
    if (match) {
      const at = match.index + match[0].length;
      this.push(buf.subarray(0, at));
      this.push(this.snippet);
      this.push(buf.subarray(at));
      this.injected = true;
      this.passthrough = true;
      this.pending = [];
    } else if (this.pendingBytes > SCAN_LIMIT) {
      this.push(buf);
      this.passthrough = true;
      this.pending = [];
    }
    done();
  }

  override _flush(done: TransformCallback): void {
    if (this.pending.length) this.push(Buffer.concat(this.pending));
    if (!this.injected) this.push(this.snippet);
    done();
  }
}
