import { createWriteStream, rmSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import {
  DEPLOY_DOWNLOAD_STALL_TIMEOUT,
  DEPLOY_DOWNLOAD_TIMEOUT,
  DEPLOY_MAX_ARTIFACT_BYTES,
} from '../constants.js';
import { PRIVATE_FILE_MODE } from '../private-files.js';

/** The checksum decides whether a file is right. The size only has to be about right. */
function maxBytes(announced: unknown): number {
  if (typeof announced !== 'number' || !(announced > 0)) return DEPLOY_MAX_ARTIFACT_BYTES;
  return Math.min(announced * 1.01 + 64 * 1024, DEPLOY_MAX_ARTIFACT_BYTES);
}

/**
 * Save an artifact. `sizeBytes` is what the dashboard says about it, 0 if unknown.
 * If the file is larger or the server does not send it in time, nothing is left behind.
 */
export async function downloadArtifact(
  url: string,
  destPath: string,
  sizeBytes: unknown
): Promise<void> {
  const limit = maxBytes(sizeBytes);
  const abort = new AbortController();
  const fail = (reason: string) => {
    const error = new Error(`Download failed: ${reason}`);
    abort.abort(error);
    return error;
  };
  const checkSize = (bytes: number) => {
    if (bytes > limit) throw fail(`the file is larger than ${Math.floor(limit)} bytes`);
  };

  const total = setTimeout(
    () => fail(`not complete after ${DEPLOY_DOWNLOAD_TIMEOUT / 1000} s`),
    DEPLOY_DOWNLOAD_TIMEOUT
  );
  const stall = setTimeout(
    () => fail(`no data for ${DEPLOY_DOWNLOAD_STALL_TIMEOUT / 1000} s`),
    DEPLOY_DOWNLOAD_STALL_TIMEOUT
  );

  try {
    const response = await fetch(url, { signal: abort.signal });
    if (!response.ok || !response.body) throw fail(String(response.status));
    checkSize(Number(response.headers.get('content-length')));

    let received = 0;
    await pipeline(
      response.body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          stall.refresh();
          received += chunk.byteLength;
          checkSize(received);
          yield chunk;
        }
      },
      createWriteStream(destPath, { mode: PRIVATE_FILE_MODE }),
      { signal: abort.signal }
    );
  } catch (err) {
    rmSync(destPath, { force: true });
    // An aborted pipeline only says that it was aborted
    throw abort.signal.aborted ? abort.signal.reason : err;
  } finally {
    clearTimeout(total);
    clearTimeout(stall);
  }
}
