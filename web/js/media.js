/** Shared import/repair detection. Container extensions also cover missing MIME types. */
const VIDEO_EXT = /\.(mp4|m4v|webm|mov|ogv|mkv|avi)$/i;
const AUDIO_EXT = /\.(wav|mp3|m4a|m4b|flac|ogg|opus|aac|aiff?|wma)$/i;

export const MEDIA_ACCEPT = 'audio/*,video/*,.wav,.mp3,.m4a,.m4b,.flac,.ogg,.opus,.aac,.aif,.aiff,.wma,.mp4,.m4v,.webm,.mov,.ogv,.mkv,.avi';

export function mediaKind(file) {
  if (/^video\//i.test(file?.type || '')) return 'video';
  if (/^audio\//i.test(file?.type || '')) return 'audio';
  return VIDEO_EXT.test(file?.name || '') ? 'video' : 'audio';
}

export function isMediaFile(file) {
  return /^(audio|video)\//i.test(file?.type || '')
    || VIDEO_EXT.test(file?.name || '') || AUDIO_EXT.test(file?.name || '');
}

export const mediaReadFailed = (error) =>
  error?.name === 'NotReadableError' || error?.name === 'NotFoundError';

// Only local source changes cancel work silently. The bridge can also reject
// the session that JS still owns with AUDIO_STALE.
export class AudioChangedError extends Error {
  constructor() {
    super('Audio changed');
    this.name = 'AbortError';
    this.code = 'AUDIO_STALE';
  }
}

// A stale snapshot and an evicted cache hit can occur on the same load.
// Reopen once for each cause, never for a decode failure on the original.
export async function retryMediaRead(read) {
  let retriedRead = false, retriedCache = false;
  for (;;) {
    try { return await read(); }
    catch (error) {
      if (error?.code === 'AUDIO_DECODE') {
        if (!error.cacheHit || retriedCache) throw error;
        retriedCache = true;
      } else {
        if (retriedRead || (!mediaReadFailed(error) && error?.code !== 'STORE_CONNECTION_LOST')) throw error;
        retriedRead = true;
      }
    }
  }
}
