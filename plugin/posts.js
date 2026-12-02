// The orchestrator's own posts (owner 2026-11-28: "too many spam messages in the team topic").
// Measured 2026-11-28 02:00-14:05 UTC: the orchestrator made 160 message-tool posts in 12 hours (43 in one hour), about
// half of everything in the team group, most of them "<project>: @<worker bot> thanks, accepted. ..." to a worker's
// bot. Each post is also part of a model turn on the most expensive model. Two limits on posts to the TEAM GROUP,
// enforced in every mode:
// - no acknowledgement or thank-you posts (the board update is the record; the worker's bot does not read them);
// - at most `perHour` posts in any rolling hour.
// The owner's private chat and other chats (monitoring, SEO) are not limited, and the orchestrator's answers to the
// owner's own messages are turn replies, not this tool, so they always go.
// Pure: no OpenClaw imports, so it is unit-testable.

const DEFAULT_POSTS = { perHour: 6, noAcks: true };

const ACK_WORD = /\b(?:thanks|thank you|thx|accepted|acknowledged|noted|got it|roger|great work|nice work|good work|well done)\b/i;
const PREFIX = /^\s*(?:[\w.\-]{1,30}(?: [\w.\-]{1,30})?:\s*)?/;   // "shop-api: " (one or two words before a colon)
const BOT_MENTIONS = /^(?:@\w+_bot\b[\s,:]*)+/i;                   // "@team_devops_bot " (agents' bots only, never the owner)
const LINK = /https?:\/\/|![0-9]+\b|#[0-9]+\b|\b[0-9a-f]{8}\b/i;    // a URL, an MR/PR number or a board item id: a result

// An acknowledgement: addressed to an agent's bot with an acknowledgement in its first sentence ("@devops_bot token
// guard accepted. I checked PR #6."; the bots do not read the group, so such a post only reaches the owner), or a short
// post with no link or id that opens with one ("Thanks, noted.").
function isAckPost(text) {
  const raw = String(text || "");
  const body = raw.replace(PREFIX, "");
  const m = body.match(BOT_MENTIONS);
  if (m) {
    const first = body.slice(m[0].length).split(/[.!\n]/)[0].slice(0, 80);
    return raw.length <= 600 && ACK_WORD.test(first);
  }
  if (raw.length > 400 || LINK.test(raw)) return false;
  return new RegExp(`^${ACK_WORD.source}`, "i").test(body);
}

// Where a message-tool send goes: "owner" (the owner's private chat), "team" (the team group) or "other".
// A send with no target goes to the chat of the session it is made from.
function postTarget({ target, sessionKey, ownerId, teamChat }) {
  const t = String(target || "").replace(/^telegram:/, "");
  const owner = String(ownerId || "");
  const team = String(teamChat || "");
  if (t) {
    if (owner && t === owner) return "owner";
    if (team && t.includes(team)) return "team";
    return team ? "other" : "team";
  }
  const key = String(sessionKey || "");
  if (owner && key.includes(owner) && !key.includes(":group:")) return "owner";
  if (team && key.includes(team)) return "team";
  if (/:explicit:/.test(key)) return "team";   // the wake session posts to the team group
  return "other";
}

function mergePostsConfig(raw) {
  const cfg = Object.assign({}, DEFAULT_POSTS, raw || {});
  cfg.perHour = Number.isFinite(Number(cfg.perHour)) ? Number(cfg.perHour) : DEFAULT_POSTS.perHour;
  cfg.noAcks = cfg.noAcks !== false;
  return cfg;
}

// A rolling one-hour window of post times (ms). `record` only after a post was allowed.
function createPostWindow() {
  const times = [];
  const prune = (now) => { while (times.length && now - times[0] >= 3600000) times.shift(); };
  return {
    count(now) { prune(now); return times.length; },
    record(now) { prune(now); times.push(now); },
    nextFreeAt(now) { prune(now); return times.length ? times[0] + 3600000 : now; },
  };
}

export { DEFAULT_POSTS, isAckPost, postTarget, mergePostsConfig, createPostWindow };
