'use strict';
/**
 * Platform registry — the one place that says what a channel can carry.
 *
 * Drivers, validation, /api/config and the dashboard all read their limits from here,
 * so a number is never hard-coded in two places (RC2.0, workstreams W1 + W5).
 * Adding a platform means adding one entry here and one driver in src/drivers.
 */

function normalizeType(t) {
  const v = String(t || '').toLowerCase();
  return v === 'twitter' ? 'x' : v;
}

/** Characters as people count them (code points), not UTF-16 units. */
const charCount = (s) => [...String(s == null ? '' : s)].length;

// `mediaUpload: true` means the driver in this repo actually uploads the file.
// Without it a post that carries media is refused with a clear message (validation).
const PLATFORMS = {
  x: { label: 'X', textLimit: 280, thread: true, media: ['image', 'video', 'gif'], mediaUpload: true, mediaUploadKinds: ['image', 'gif'], maxMedia: 4, maxMediaBytes: 5 * 1024 * 1024 },
  linkedin: { label: 'LinkedIn', textLimit: 3000, thread: false, media: ['image', 'video'], mediaUpload: true, mediaUploadKinds: ['image'], maxMedia: 9, maxMediaBytes: 200 * 1024 * 1024 },
  reddit: { label: 'Reddit', textLimit: 40000, titleLimit: 300, thread: false, media: ['image'], maxMedia: 1, maxMediaBytes: 20 * 1024 * 1024 },
  bluesky: { label: 'Bluesky', textLimit: 300, thread: false, media: ['image'], maxMedia: 4, maxMediaBytes: 1 * 1024 * 1024 },
  webhook: { label: 'Webhook', textLimit: null, thread: false, media: [] },
  sandbox: { label: 'Sandbox', textLimit: null, thread: true, media: ['image', 'video', 'gif'], mediaUpload: true, mediaUploadKinds: ['image', 'video', 'gif'], maxMedia: 10, maxMediaBytes: 25 * 1024 * 1024 },

  mastodon: { label: 'Mastodon', textLimit: 500, thread: true, media: ['image', 'video'], mediaUpload: true, mediaUploadKinds: ['image', 'video'], maxMedia: 4, maxMediaBytes: 16 * 1024 * 1024 },
  telegram: { label: 'Telegram', textLimit: 4096, thread: false, media: ['image'], mediaUpload: true, mediaUploadKinds: ['image'], maxMedia: 10, maxMediaBytes: 10 * 1024 * 1024 },
  discord: { label: 'Discord', textLimit: 2000, thread: false, media: ['image', 'video'], mediaUpload: true, mediaUploadKinds: ['image', 'video'], maxMedia: 10, maxMediaBytes: 25 * 1024 * 1024 },
  wordpress: { label: 'WordPress', textLimit: null, titleLimit: 200, requiresTitle: true, thread: false, media: ['image'], mediaUpload: true, mediaUploadKinds: ['image'], maxMedia: 1, maxMediaBytes: 20 * 1024 * 1024 },
  facebook: { label: 'Facebook', textLimit: 63206, thread: false, media: ['image'], mediaUpload: true, mediaUploadKinds: ['image'], maxMedia: 10, maxMediaBytes: 25 * 1024 * 1024 },
  threads: { label: 'Threads', textLimit: 500, thread: true, media: ['image'], mediaUpload: true, mediaUploadKinds: ['image'], maxMedia: 20, maxMediaBytes: 8 * 1024 * 1024 },
  instagram: { label: 'Instagram', textLimit: 2200, thread: false, media: ['image', 'video'], mediaUpload: true, mediaUploadKinds: ['image', 'video'], requiresMedia: true, maxMedia: 10, maxMediaBytes: 100 * 1024 * 1024 },
  pinterest: { label: 'Pinterest', textLimit: 500, titleLimit: 100, requiresTitle: true, thread: false, media: ['image'], mediaUpload: true, mediaUploadKinds: ['image'], requiresMedia: true, maxMedia: 1, maxMediaBytes: 20 * 1024 * 1024 },
  youtube: { label: 'YouTube', textLimit: 5000, titleLimit: 100, requiresTitle: true, thread: false, media: ['video'], mediaUpload: true, mediaUploadKinds: ['video'], maxMedia: 1, maxMediaBytes: 256 * 1024 * 1024 },
  tiktok: { label: 'TikTok', textLimit: 2200, thread: false, media: ['video'], mediaUpload: true, mediaUploadKinds: ['video'], maxMedia: 1, maxMediaBytes: 256 * 1024 * 1024 },
};

/** Capabilities for a channel type, or null when the type is unknown. */
function capabilities(type) {
  const t = normalizeType(type);
  return PLATFORMS[t] ? { type: t, ...PLATFORMS[t] } : null;
}

/** Every platform, for /api/config. */
function describe() { return Object.fromEntries(Object.keys(PLATFORMS).map((t) => [t, capabilities(t)])); }

/** Text, title and thread for one platform, after platformOverrides. */
function textFor(post, type) {
  const t = normalizeType(type);
  const o = (post.platformOverrides || {})[t] || (t === 'x' ? (post.platformOverrides || {}).twitter : null) || {};
  return { text: (o.content || post.content || '').trim(), title: o.title, thread: o.thread };
}

/** The parts a platform actually receives: an explicit thread array, or text split on --- lines. */
function threadParts(post, type) {
  const { text, thread } = textFor(post, type);
  if (Array.isArray(thread) && thread.length) return thread.map((s) => String(s).trim());
  return text.split(/\n-{3,}\n/).map((s) => s.trim()).filter(Boolean);
}

/**
 * What would stop this post going to this channel. An empty array means it can be published.
 * Media checks only run when the post carries `media: [{ kind, bytes }]` (RC2.2).
 */
function validateForChannel(channel, post) {
  const type = normalizeType(channel && channel.type);
  const caps = capabilities(type);
  if (!caps) return [`Unsupported channel type: ${channel && channel.type}`];
  const errors = [];
  const label = caps.label;
  const { text, thread } = textFor(post, type);
  const hasThread = Array.isArray(thread) && thread.length > 0;

  if (!text && !hasThread) errors.push(`${label}: content is empty`);

  if (!caps.thread && hasThread) {
    errors.push(`${label} does not support threads`);
  } else if (caps.textLimit) {
    const parts = caps.thread ? threadParts(post, type) : [text];
    for (const [i, part] of parts.entries()) {
      const n = charCount(part);
      if (n > caps.textLimit) {
        errors.push(parts.length > 1
          ? `${label} thread part ${i + 1} is ${n} characters; the limit is ${caps.textLimit}`
          : `${label} post is ${n} characters; the limit is ${caps.textLimit}`);
      }
    }
  }

  // A title is explicit, or derived from the first line. Platforms that need one must have a title.
  const explicitTitle = typeof textFor(post, type).title === 'string' ? textFor(post, type).title : '';
  const title = (explicitTitle || text.split('\n')[0] || '').trim();
  if (caps.titleLimit && (caps.requiresTitle || explicitTitle) && charCount(title) > caps.titleLimit) {
    errors.push(`${label} title is ${charCount(title)} characters; the limit is ${caps.titleLimit}`);
  }
  if (caps.requiresTitle && !title) errors.push(`${label} needs a title`);

  const media = Array.isArray(post.media) ? post.media : [];
  if (media.length) {
    if (caps.mediaUpload !== true) errors.push(`${label}: media publishing is not implemented yet`);
    if (media.length > (caps.maxMedia || 0)) errors.push(`${label} allows ${caps.maxMedia || 0} media file(s); this post has ${media.length}`);
    for (const m of media) {
      if (!caps.media.includes(m.kind)) errors.push(`${label} does not accept ${m.kind} files`);
      else if (Array.isArray(caps.mediaUploadKinds) && !caps.mediaUploadKinds.includes(m.kind)) errors.push(`${label}: ${m.kind} upload is not implemented yet`);
      else if (caps.maxMediaBytes && m.bytes > caps.maxMediaBytes) errors.push(`${label} ${m.kind} is ${m.bytes} bytes; the limit is ${caps.maxMediaBytes}`);
    }
  } else if (caps.requiresMedia) {
    errors.push(`${label} needs at least one ${caps.media.join(' or ')}`);
  }

  return errors;
}

module.exports = { PLATFORMS, capabilities, describe, charCount, normalizeType, textFor, threadParts, validateForChannel };
