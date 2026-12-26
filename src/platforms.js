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

const PLATFORMS = {
  x: { label: 'X', textLimit: 280, thread: true, media: ['image', 'video', 'gif'], maxMedia: 4, maxMediaBytes: 5 * 1024 * 1024 },
  linkedin: { label: 'LinkedIn', textLimit: 3000, thread: false, media: ['image', 'video'], maxMedia: 9, maxMediaBytes: 200 * 1024 * 1024 },
  reddit: { label: 'Reddit', textLimit: 40000, titleLimit: 300, thread: false, media: ['image'], maxMedia: 1, maxMediaBytes: 20 * 1024 * 1024 },
  bluesky: { label: 'Bluesky', textLimit: 300, thread: false, media: ['image'], maxMedia: 4, maxMediaBytes: 1 * 1024 * 1024 },
  webhook: { label: 'Webhook', textLimit: null, thread: false, media: [] },
  sandbox: { label: 'Sandbox', textLimit: null, thread: true, media: ['image', 'video', 'gif'] },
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

  // Only an explicit title is checked; without one Reddit derives it from the first line.
  if (caps.titleLimit && typeof textFor(post, type).title === 'string' && charCount(textFor(post, type).title) > caps.titleLimit) {
    errors.push(`${label} title is ${charCount(textFor(post, type).title)} characters; the limit is ${caps.titleLimit}`);
  }

  if (Array.isArray(post.media) && post.media.length) {
    if (post.media.length > (caps.maxMedia || 0)) errors.push(`${label} allows ${caps.maxMedia || 0} media file(s); this post has ${post.media.length}`);
    for (const m of post.media) {
      if (!caps.media.includes(m.kind)) errors.push(`${label} does not accept ${m.kind} files`);
      else if (caps.maxMediaBytes && m.bytes > caps.maxMediaBytes) errors.push(`${label} ${m.kind} is ${m.bytes} bytes; the limit is ${caps.maxMediaBytes}`);
    }
  }

  return errors;
}

module.exports = { PLATFORMS, capabilities, describe, charCount, normalizeType, textFor, threadParts, validateForChannel };
