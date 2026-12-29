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

// A stale WebKit snapshot or an evicted, undecodable cache hit needs a fresh
// lookup and bridge session. Never retry a decode failure on the original.
export async function retryMediaRead(read) {
  try { return await read(); }
  catch (error) {
    const badCache = error?.code === 'AUDIO_DECODE' && error.cacheHit;
    if (!badCache && !mediaReadFailed(error) && error?.code !== 'STORE_CONNECTION_LOST') throw error;
    return read();
  }
}
