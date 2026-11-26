import Bolt from "@slack/bolt";
import { randomUUID } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { config } from "./config.js";
import { addCallToAction, joinCallToAction, splitCallToAction, generatePostText, revisePublishedPost, type ContentStyle } from "./postWriter.js";
import { generateContentPillars, scheduledDatesInWindow, scheduleCalendarEntries, CALENDAR_DURATIONS } from "./calendar.js";
import { publishPost, updatePost, uploadImage } from "./linkedin.js";
import { createConnectUrl, disconnectLinkedInAccount, getLinkedInAccount, isExpiringSoon, type LinkedInAccount } from "./linkedinAccounts.js";
import { generatePostImage, type PostImage } from "./imageGen.js";
import {
  ROLES,
  MAX_CUSTOM_TITLE_CHARS,
  findRole,
  getUserRole,
  setUserRole,
  markRoleSkipped,
  shouldAskForRole,
  generateCustomRoleContent,
  postTypesFor,
  refinementsFor,
  resolvePostType,
  resolveRefinement,
  type PostType,
  type RefinementOption,
  type RoleId,
  type RoleProfile,
} from "./roles.js";
import { redis } from "./store.js";
import {
  saveDraft,
  getDraft,
  updateDraftText,
  updateDraftImage,
  deleteDraft,
  savePendingRequest,
  getPendingRequest,
  deletePendingRequest,
  saveAwaitingCalendarTopic,
  getAwaitingCalendarTopic,
  deleteAwaitingCalendarTopic,
  saveCalendarReview,
  getCalendarReview,
  deleteCalendarReview,
  recordPublishedPost,
  listPublishedPosts,
  saveAwaitingPostEditFeedback,
  getAwaitingPostEditFeedback,
  deleteAwaitingPostEditFeedback,
  savePostEditReview,
  getPostEditReview,
  deletePostEditReview,
  type AwaitingCalendarTopic,
  type CalendarPillar,
  type PublishedPost,
  type AwaitingPostEditFeedback,
  type DraftImage,
} from "./store.js";

const { App, ExpressReceiver } = Bolt;

// Matches "create a post" anywhere in the message, case-insensitive.
const TRIGGER = new RegExp(config.triggerPhrase, "i");
// Matches "content calendar" anywhere in the message, case-insensitive.
const CALENDAR_TRIGGER = new RegExp(config.calendarTriggerPhrase, "i");
// Matches "edit post" anywhere in the message, case-insensitive.
const EDIT_TRIGGER = new RegExp(config.editTriggerPhrase, "i");
// Matches "connect linkedin" / "disconnect linkedin" anywhere in the message, case-insensitive.
const CONNECT_TRIGGER = new RegExp(config.connectTriggerPhrase, "i");
const DISCONNECT_TRIGGER = new RegExp(config.disconnectTriggerPhrase, "i");
// Matches "my role" anywhere in the message, case-insensitive, plus the natural ways of asking to
// change it ("change role", "switch my role", "update role", "set my role", "edit role").
const CHANGE_ROLE_PHRASES = /\b(change|switch|update|set|edit)\s+(my\s+)?role\b/;
const ROLE_TRIGGER = new RegExp(`${config.roleTriggerPhrase}|${CHANGE_ROLE_PHRASES.source}`, "i");
// Strips a leading connector word left behind after the trigger phrase, e.g.
// "create a post on Zoho IoT" -> topic "Zoho IoT" instead of "on Zoho IoT".
const LEADING_CONNECTOR = /^(on|about|regarding|for)\s+/i;

const WEEKDAYS = [
  { label: "Monday", value: "1" },
  { label: "Tuesday", value: "2" },
  { label: "Wednesday", value: "3" },
  { label: "Thursday", value: "4" },
  { label: "Friday", value: "5" },
  { label: "Saturday", value: "6" },
  { label: "Sunday", value: "0" },
];

// The post types depend on the requester's role (see postTypesFor in roles.ts).
function stylePromptText(role: RoleProfile | undefined): string {
  return role ? `What kind of post should this be? _(options for ${role.label})_` : "How should this post be written?";
}

function styleBlocks(pendingId: string, types: PostType[], role: RoleProfile | undefined) {
  return [
    { type: "section" as const, text: { type: "mrkdwn" as const, text: stylePromptText(role) } },
    {
      type: "actions" as const,
      block_id: "linkedin_style",
      elements: types.map((t) => ({
        type: "button" as const,
        text: { type: "plain_text" as const, text: t.label },
        action_id: `style_${t.id}`,
        value: pendingId,
      })),
    },
    {
      // Changing the role here redraws this picker with the new role's post types.
      type: "actions" as const,
      block_id: "linkedin_style_role",
      elements: [
        {
          type: "button" as const,
          text: { type: "plain_text" as const, text: role ? "🎭 Change role" : "🎭 Set role" },
          action_id: "change_role_from_style",
          value: pendingId,
        },
      ],
    },
  ];
}

function postTypeLabel(id: string, role: RoleProfile | undefined): string {
  return resolvePostType(id, role)?.label ?? id;
}

// Kept next to confirmBlocks so the rendered section text and the `text` notification
// fallback passed alongside it can't drift apart.
function confirmPromptText(hasImage: boolean, imageError?: string): string {
  // A failed *retry* keeps the poster the draft already had, so that case has to read
  // differently from a first attempt that produced nothing at all.
  if (imageError && hasImage) return `⚠️ Couldn't design a new poster: ${imageError}\n\nThe previous poster is still attached — post it as-is, try again, or go text-only?`;
  if (imageError) return `⚠️ Couldn't design a poster: ${imageError}\n\nPost the text on its own, or try the poster again?`;
  if (hasImage) return "Post the text above, with this poster, to LinkedIn?";
  return "Post the above to LinkedIn?";
}

function confirmBlocks(draftId: string, hasImage: boolean, imageError?: string, hasCta = false) {
  return [
    { type: "section" as const, text: { type: "mrkdwn" as const, text: confirmPromptText(hasImage, imageError) } },
    {
      type: "actions" as const,
      block_id: "linkedin_confirm",
      elements: [
        { type: "button" as const, text: { type: "plain_text" as const, text: hasImage ? "✅ Post with Poster" : "✅ Post to LinkedIn" }, style: "primary" as const, action_id: "approve_post", value: draftId },
        // Offered whenever posters are switched on at all, not just when one exists, so a
        // failed generation can be retried instead of leaving text-only as the only way out.
        ...(config.postImages
          ? [{ type: "button" as const, text: { type: "plain_text" as const, text: hasImage ? "🖼️ New Poster" : "🖼️ Design a Poster" }, action_id: "regenerate_image", value: draftId }]
          : []),
        ...(hasImage
          ? [{ type: "button" as const, text: { type: "plain_text" as const, text: "📄 Text Only" }, action_id: "approve_post_text_only", value: draftId }]
          : []),
        ...(config.calendlyUrl && !hasCta
          ? [{ type: "button" as const, text: { type: "plain_text" as const, text: "📅 Add Calendly CTA" }, action_id: "add_cta", value: draftId }]
          : []),
        { type: "button" as const, text: { type: "plain_text" as const, text: "❌ Reject" }, style: "danger" as const, action_id: "reject_post", value: draftId },
      ],
    },
  ];
}

function regenerateBlocks(draftId: string, options: RefinementOption[]) {
  return [
    { type: "section" as const, text: { type: "mrkdwn" as const, text: "What would you like to change?" } },
    {
      type: "actions" as const,
      block_id: "linkedin_regenerate",
      elements: [
        ...options.map((o) => ({
          type: "button" as const,
          text: { type: "plain_text" as const, text: o.label },
          // "refine_", not "regenerate_": regenerate_image and regenerate_calendar already exist.
          action_id: `refine_${o.id}`,
          value: draftId,
        })),
        { type: "button" as const, text: { type: "plain_text" as const, text: "🗑️ Dismiss" }, style: "danger" as const, action_id: "dismiss_draft", value: draftId },
      ],
    },
  ];
}

// Slack's `actions` block only supports buttons/overflow/checkboxes/radio/select-menus —
// multi-select menus and timepickers are only valid as a `section` block's single
// `accessory`, so each field gets its own section here; the submit button is the only
// thing that actually goes in an `actions` block.
function calendarFormBlocks(pendingId: string, types: PostType[]) {
  return [
    {
      type: "section" as const,
      block_id: "calendar_style_block",
      text: { type: "mrkdwn" as const, text: "*Content style*" },
      accessory: {
        type: "static_select" as const,
        action_id: "calendar_style_select",
        placeholder: { type: "plain_text" as const, text: "Choose a style" },
        options: types.map((t) => ({ text: { type: "plain_text" as const, text: t.label }, value: t.id })),
      },
    },
    {
      type: "section" as const,
      block_id: "calendar_weekday_block",
      text: { type: "mrkdwn" as const, text: "*Days to post*" },
      accessory: {
        type: "multi_static_select" as const,
        action_id: "calendar_weekday_select",
        placeholder: { type: "plain_text" as const, text: "Choose days" },
        options: WEEKDAYS.map((w) => ({ text: { type: "plain_text" as const, text: w.label }, value: w.value })),
      },
    },
    {
      type: "section" as const,
      block_id: "calendar_time_block",
      text: { type: "mrkdwn" as const, text: "*Time to post*" },
      accessory: {
        type: "timepicker" as const,
        action_id: "calendar_time_picker",
        placeholder: { type: "plain_text" as const, text: "Choose a time" },
      },
    },
    {
      type: "section" as const,
      block_id: "calendar_duration_block",
      text: { type: "mrkdwn" as const, text: "*Calendar length*" },
      accessory: {
        type: "static_select" as const,
        action_id: "calendar_duration_select",
        placeholder: { type: "plain_text" as const, text: "Weekly or monthly?" },
        options: CALENDAR_DURATIONS.map((d) => ({ text: { type: "plain_text" as const, text: d.label }, value: d.duration })),
      },
    },
    {
      type: "actions" as const,
      block_id: "calendar_generate_actions",
      elements: [
        {
          type: "button" as const,
          text: { type: "plain_text" as const, text: "📅 Generate Calendar" },
          style: "primary" as const,
          action_id: "calendar_generate_submit",
          value: pendingId,
        },
      ],
    },
  ];
}

function calendarReviewBlocks(reviewId: string, gridText: string, summaryText: string) {
  return [
    { type: "section" as const, text: { type: "mrkdwn" as const, text: gridText } },
    { type: "section" as const, text: { type: "mrkdwn" as const, text: summaryText } },
    {
      type: "actions" as const,
      block_id: "calendar_review_actions",
      elements: [
        { type: "button" as const, text: { type: "plain_text" as const, text: "✅ Approve & Schedule" }, style: "primary" as const, action_id: "approve_calendar", value: reviewId },
        { type: "button" as const, text: { type: "plain_text" as const, text: "🔄 Regenerate" }, action_id: "regenerate_calendar", value: reviewId },
        { type: "button" as const, text: { type: "plain_text" as const, text: "🗑️ Dismiss" }, style: "danger" as const, action_id: "dismiss_calendar", value: reviewId },
      ],
    },
  ];
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Renders an epoch-seconds timestamp back into the requester's local wall-clock time,
// using the same fixed tz-offset trick as calendar.ts's scheduledDatesInWindow.
function formatScheduledDate(epochSeconds: number, tzOffsetSeconds: number): string {
  const local = new Date((epochSeconds + tzOffsetSeconds) * 1000);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const hours24 = local.getUTCHours();
  const minutes = local.getUTCMinutes().toString().padStart(2, "0");
  const hours12 = ((hours24 + 11) % 12) + 1;
  const ampm = hours24 < 12 ? "AM" : "PM";
  return `${days[local.getUTCDay()]}, ${MONTHS_SHORT[local.getUTCMonth()]} ${local.getUTCDate()} at ${hours12}:${minutes} ${ampm}`;
}

function calendarSummaryText(topic: string, contentStyle: ContentStyle, durationDays: number, pillars: CalendarPillar[], tzOffsetSeconds: number, role?: RoleProfile): string {
  const styleLabel = postTypeLabel(contentStyle, role);
  const durationLabel = CALENDAR_DURATIONS.find((d) => d.days === durationDays)?.label ?? `${durationDays}-day`;
  const lines = pillars.map((p, i) => `${i + 1}. *${formatScheduledDate(p.scheduledAt, tzOffsetSeconds)}* — ${p.pillar}`);
  return `*Content calendar: ${topic}* (${styleLabel}, ${durationLabel})\n\n${lines.join("\n")}\n\nApprove to schedule these ${pillars.length} posts — each will be generated and sent here for confirmation on its date.`;
}

// Renders a Mon-Sun text calendar grid (in a monospace code block) covering full weeks
// from the earliest to latest scheduled post, with each post's pillar name in its date's
// cell — a compact visual companion to the detailed list in calendarSummaryText.
function calendarGridText(pillars: CalendarPillar[], tzOffsetSeconds: number): string {
  const COL_WIDTH = 15;
  // Plain ASCII only (no "▸"/"…") and code-point-aware (not raw UTF-16 slice/length) so a
  // stray non-ASCII character in real content can't silently break column alignment or get
  // corrupted mid-surrogate-pair — pillar names are sanitized upstream, but this is the
  // layer that actually determines what renders, so it shouldn't depend on that alone.
  const pad = (s: string, width: number) => {
    const chars = Array.from(s);
    if (chars.length <= width) return s + " ".repeat(width - chars.length);
    return chars.slice(0, Math.max(0, width - 3)).join("") + "...";
  };
  const toLocalDay = (epochSeconds: number) => {
    const d = new Date((epochSeconds + tzOffsetSeconds) * 1000);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  };
  const mondayFirstDow = (d: Date) => (d.getUTCDay() + 6) % 7; // 0 = Monday .. 6 = Sunday
  const dateKey = (d: Date) => `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`;

  const sorted = [...pillars].sort((a, b) => a.scheduledAt - b.scheduledAt);
  const pillarByDate = new Map(sorted.map((p) => [dateKey(toLocalDay(p.scheduledAt)), p.pillar]));

  const gridStart = toLocalDay(sorted[0].scheduledAt);
  gridStart.setUTCDate(gridStart.getUTCDate() - mondayFirstDow(gridStart));
  const gridEnd = toLocalDay(sorted[sorted.length - 1].scheduledAt);
  gridEnd.setUTCDate(gridEnd.getUTCDate() + (6 - mondayFirstDow(gridEnd)));

  const lines: string[] = [["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => pad(d, COL_WIDTH)).join("")];

  for (const cursor = new Date(gridStart); cursor.getTime() <= gridEnd.getTime(); cursor.setUTCDate(cursor.getUTCDate() + 7)) {
    const dateLine: string[] = [];
    const pillarLine: string[] = [];
    for (let i = 0; i < 7; i++) {
      const day = new Date(cursor);
      day.setUTCDate(day.getUTCDate() + i);
      const pillar = pillarByDate.get(dateKey(day));
      dateLine.push(pad(`${pillar ? "* " : "  "}${MONTHS_SHORT[day.getUTCMonth()]} ${day.getUTCDate()}`, COL_WIDTH));
      pillarLine.push(pad(pillar ? `  ${pillar}` : "", COL_WIDTH));
    }
    lines.push(dateLine.join(""), pillarLine.join(""));
  }

  return "```\n" + lines.join("\n") + "\n```";
}

// ExpressReceiver over Slack's HTTP Events API + Interactivity, instead of Socket Mode —
// a Vercel serverless function can't hold a persistent WebSocket connection open.
export const receiver = new ExpressReceiver({
  signingSecret: config.slackSigningSecret,
  endpoints: "/api/slack/events",
});

export const app = new App({
  token: config.slackBotToken,
  receiver,
});

// ---- Per-user LinkedIn accounts ----
//
// Every flow posts as whoever started it in Slack. These prompts are all ephemeral: the
// connect link is bound to the person it's shown to, so it must never be visible to anyone else.
//
// Callers reacting to a message pass msg.thread_ts (undefined for a top-level message), never
// msg.ts: an ephemeral reply threaded under a message that has no visible replies yet is
// unreachable — Slack shows no thread to open — so the user would see no response at all.

async function sendConnectPrompt(client: any, channel: string, user: string, threadTs: string | undefined, message: string): Promise<void> {
  const url = await createConnectUrl(user);
  await client.chat.postEphemeral({
    channel,
    user,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    text: `${message} ${url}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: message } },
      {
        type: "actions",
        elements: [{ type: "button", text: { type: "plain_text", text: "🔗 Connect LinkedIn" }, style: "primary", url, action_id: "connect_linkedin_link" }],
      },
      { type: "context", elements: [{ type: "mrkdwn", text: "This link is just for you and works once, for 15 minutes." }] },
    ],
  });
}

/**
 * Returns the Slack user's LinkedIn account, or prompts them (privately) to connect one and
 * returns undefined. Also nudges them to reconnect when the token is close to expiring, since
 * LinkedIn gives self-serve apps no refresh token.
 */
async function requireLinkedInAccount(client: any, channel: string, user: string, threadTs?: string): Promise<LinkedInAccount | undefined> {
  const account = await getLinkedInAccount(user);
  if (!account) {
    await sendConnectPrompt(client, channel, user, threadTs, "Connect your LinkedIn account first, so posts you create here go to *your* profile. It's a one-time step.");
    return undefined;
  }
  if (isExpiringSoon(account)) {
    await sendConnectPrompt(client, channel, user, threadTs, `Heads up: your LinkedIn connection expires on ${formatPublishedDate(account.expiresAt)}. Reconnect to keep posting without interruption.`);
  }
  return account;
}

/**
 * Only the person a draft/calendar/edit belongs to can act on it, since it publishes to their
 * LinkedIn. Anyone else clicking gets a private note and nothing changes.
 */
async function ensureOwner(client: any, channel: string, actor: string, owner: string, threadTs?: string): Promise<boolean> {
  if (actor === owner) return true;
  await client.chat.postEphemeral({
    channel,
    user: actor,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    text: `Only <@${owner}> can do that, since this one goes to their LinkedIn. Say "${config.triggerPhrase} ..." to make your own.`,
  });
  return false;
}

async function handleConnect(msg: any, client: any) {
  const threadTs = msg.thread_ts;
  try {
    const existing = await getLinkedInAccount(msg.user);
    const message = existing
      ? `You're connected as *${existing.name}*. Use the button to reconnect, or to switch to a different LinkedIn account.`
      : "Connect your LinkedIn account so posts you create here go to your profile.";
    await sendConnectPrompt(client, msg.channel, msg.user, threadTs, message);
  } catch (err: any) {
    console.error(err);
    await client.chat.postEphemeral({ channel: msg.channel, user: msg.user, thread_ts: threadTs, text: `Couldn't start the LinkedIn connection: ${err.message}` });
  }
}

async function handleDisconnect(msg: any, client: any) {
  const threadTs = msg.thread_ts;
  try {
    const removed = await disconnectLinkedInAccount(msg.user);
    await client.chat.postEphemeral({
      channel: msg.channel,
      user: msg.user,
      thread_ts: threadTs,
      text: removed ? "Disconnected. Nothing will be posted to your LinkedIn until you connect again." : "You don't have a LinkedIn account connected here.",
    });
  } catch (err: any) {
    console.error(err);
    await client.chat.postEphemeral({ channel: msg.channel, user: msg.user, thread_ts: threadTs, text: `Something went wrong: ${err.message}` });
  }
}

// URL buttons open the link client-side but Slack still sends an interaction for them,
// which has to be acked or the user sees a warning icon.
app.action("connect_linkedin_link", async ({ ack }) => {
  await ack();
});

// ---- Roles ----
//
// Each person picks the role they post as (see src/roles.ts), which shapes the angle and voice
// of everything written for them. New users are asked right after connecting LinkedIn; anyone
// already connected is asked once, the next time they start a flow, and their request carries on
// as soon as they pick (or skip). "my role" shows and changes it any time. All of it is
// ephemeral, so only that person sees it.

const ROLE_RESUME_TTL_SECONDS = 30 * 60;
const roleResumeKey = (id: string) => `role-resume:${id}`;

// The message that was interrupted by the one-time role question, replayed through routeMessage
// once they answer, so they don't have to type it again.
interface RoleResume {
  user: string;
  msg: { text: string; channel: string; user: string; ts: string; thread_ts?: string };
}

// Where to report back after a role is chosen in the "type your own" modal, which has no
// message of its own to update.
interface RoleChoiceContext {
  resumeId?: string;
  responseUrl?: string;
  // The post-type picker the role was changed from, redrawn with the new role's post types.
  styleMessage?: StyleMessageRef;
}

interface StyleMessageRef {
  pendingId: string;
  channel: string;
  ts: string;
}

// The picker's block id carries the resume id and the style message, because a select's own
// value is the option picked. Slack channel ids and message ts never contain ":" or "|".
function rolePickerBlockId(resumeId: string | undefined, styleMessage: StyleMessageRef | undefined): string {
  const style = styleMessage ? `${styleMessage.pendingId}|${styleMessage.channel}|${styleMessage.ts}` : "";
  return `role_picker:${resumeId ?? ""}:${style}`;
}

function parseRolePickerBlockId(blockId: string): Pick<RoleChoiceContext, "resumeId" | "styleMessage"> {
  const [, resumeId, style] = blockId.split(":");
  const [pendingId, channel, ts] = (style ?? "").split("|");
  return {
    resumeId: resumeId || undefined,
    styleMessage: pendingId && channel && ts ? { pendingId, channel, ts } : undefined,
  };
}

function draftHeader(requestedBy: string, role: RoleProfile | undefined): string {
  return role
    ? `*Draft LinkedIn post for <@${requestedBy}>* · _written as ${role.label}_`
    : `*Draft LinkedIn post for <@${requestedBy}>:*`;
}

function rolePickerBlocks(intro: string, current: RoleProfile | undefined, resumeId?: string, styleMessage?: StyleMessageRef) {
  const options = ROLES.map((r) => ({ text: { type: "plain_text" as const, text: r.label }, value: r.id }));
  const initial = current && !current.custom ? options.find((o) => o.value === current.id) : undefined;
  return [
    { type: "section" as const, text: { type: "mrkdwn" as const, text: intro } },
    {
      type: "actions" as const,
      block_id: rolePickerBlockId(resumeId, styleMessage),
      elements: [
        {
          type: "static_select" as const,
          action_id: "select_role",
          placeholder: { type: "plain_text" as const, text: "Choose your role" },
          options,
          ...(initial ? { initial_option: initial } : {}),
        },
        ...(resumeId
          ? [{ type: "button" as const, text: { type: "plain_text" as const, text: "Skip for now" }, action_id: "skip_role", value: resumeId }]
          : []),
      ],
    },
    {
      type: "context" as const,
      elements: [{ type: "mrkdwn" as const, text: `Your role shapes the angle and voice of every post I write for you. Say "${config.roleTriggerPhrase}" any time to change it.` }],
    },
  ];
}

export async function sendRolePicker(
  client: any,
  channel: string,
  user: string,
  threadTs: string | undefined,
  intro: string,
  resumeId?: string,
  styleMessage?: StyleMessageRef
): Promise<void> {
  const current = await getUserRole(user);
  await client.chat.postEphemeral({
    channel,
    user,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    text: intro,
    blocks: rolePickerBlocks(intro, current, resumeId, styleMessage),
  });
}

/**
 * Asks someone who has never picked a role (and never skipped) to choose one before their first
 * post, parking their message so it runs as soon as they answer. Returns false when it asked.
 */
async function ensureRoleChosen(msg: any, client: any): Promise<boolean> {
  if (!(await shouldAskForRole(msg.user))) return true;

  const resumeId = randomUUID();
  const resume: RoleResume = {
    user: msg.user,
    msg: { text: msg.text, channel: msg.channel, user: msg.user, ts: msg.ts, ...(msg.thread_ts ? { thread_ts: msg.thread_ts } : {}) },
  };
  await redis.set(roleResumeKey(resumeId), resume, { ex: ROLE_RESUME_TTL_SECONDS });

  await sendRolePicker(
    client,
    msg.channel,
    msg.user,
    msg.thread_ts,
    "Quick one before I start: *what's your role?* I'll use it to pick the angle and match the voice of your posts. Your request carries on as soon as you choose.",
    resumeId
  );
  return false;
}

async function handleRoleCommand(msg: any, client: any) {
  try {
    const current = await getUserRole(msg.user);
    const intro = current
      ? `You're posting as *${current.label}*. Pick another role to change it.`
      : "Pick your role, and I'll write your posts from that angle and in that voice.";
    await sendRolePicker(client, msg.channel, msg.user, msg.thread_ts, intro);
  } catch (err: any) {
    console.error(err);
    await client.chat.postEphemeral({ channel: msg.channel, user: msg.user, thread_ts: msg.thread_ts, text: `Something went wrong: ${err.message}` });
  }
}

// Swaps the ephemeral role picker for a confirmation. Ephemeral messages can only be changed
// through the response_url Slack sends with the click.
async function replaceEphemeral(responseUrl: string | undefined, text: string): Promise<void> {
  if (!responseUrl) return;
  try {
    await fetch(responseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ replace_original: true, text }),
    });
  } catch (err) {
    console.error("Couldn't update the role picker:", err);
  }
}

const ROLE_CONFIRMATION_SECONDS = 10;

// Removes a role confirmation once it has been on screen for ROLE_CONFIRMATION_SECONDS, so it
// doesn't clutter the channel. Error messages are left up.
async function deleteEphemeralAfterDelay(responseUrl: string | undefined, shownAt: number): Promise<void> {
  if (!responseUrl) return;
  const remaining = ROLE_CONFIRMATION_SECONDS * 1000 - (Date.now() - shownAt);
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  try {
    await fetch(responseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ delete_original: true }),
    });
  } catch (err) {
    console.error("Couldn't remove the role confirmation:", err);
  }
}

// Replays the message the role question interrupted, if it's still waiting and belongs to them.
async function resumeAfterRole(client: any, user: string, resumeId: string | undefined): Promise<void> {
  if (!resumeId) return;
  const resume = await redis.getdel<RoleResume>(roleResumeKey(resumeId));
  if (!resume || resume.user !== user) return;
  await routeMessage(resume.msg, client);
}

// Redraws the post-type picker the role was changed from, so its buttons match the new role.
// Left alone if the request has expired or already been drafted, or belongs to someone else.
async function refreshStyleMessage(client: any, user: string, role: RoleProfile, ref: StyleMessageRef | undefined): Promise<void> {
  if (!ref) return;
  try {
    const pending = await getPendingRequest(ref.pendingId);
    if (!pending || pending.requestedBy !== user) return;
    await client.chat.update({
      channel: ref.channel,
      ts: ref.ts,
      text: stylePromptText(role),
      blocks: styleBlocks(ref.pendingId, postTypesFor(role), role),
    });
  } catch (err) {
    console.error("Couldn't refresh the post type picker after a role change:", err);
  }
}

async function applyRoleChoice(client: any, user: string, roleId: RoleId, customTitle: string | undefined, ctx: RoleChoiceContext): Promise<void> {
  try {
    let role = await setUserRole(user, roleId, customTitle);
    let note = "";
    if (role.custom) {
      await replaceEphemeral(ctx.responseUrl, `Setting you up as *${role.label}* and writing post types for that role… :writing_hand:`);
      if (await generateCustomRoleContent(user)) {
        role = (await getUserRole(user)) ?? role;
      } else {
        note = `\n_Couldn't tailor post types to this title just now, so you'll get the standard ones. Say "${config.roleTriggerPhrase}" and pick Other again to retry._`;
      }
    }
    const types = postTypesFor(role).map((t) => t.label).join(" · ");
    await replaceEphemeral(
      ctx.responseUrl,
      `✅ Role set to *${role.label}*. Your posts will take that angle and sound like it.\nYour post types: ${types}${note}\nSay "${config.roleTriggerPhrase}" to change your role any time.`
    );
    const shownAt = Date.now();
    await refreshStyleMessage(client, user, role, ctx.styleMessage);
    await Promise.all([resumeAfterRole(client, user, ctx.resumeId), deleteEphemeralAfterDelay(ctx.responseUrl, shownAt)]);
  } catch (err: any) {
    console.error("Saving role failed:", err);
    await replaceEphemeral(ctx.responseUrl, `Couldn't save your role: ${err.message}. Say "${config.roleTriggerPhrase}" to try again.`);
  }
}

function customRoleModal(ctx: RoleChoiceContext) {
  return {
    type: "modal" as const,
    callback_id: "role_custom_modal",
    private_metadata: JSON.stringify(ctx),
    title: { type: "plain_text" as const, text: "Your role" },
    submit: { type: "plain_text" as const, text: "Save" },
    close: { type: "plain_text" as const, text: "Cancel" },
    blocks: [
      {
        type: "input" as const,
        block_id: "role_title_block",
        label: { type: "plain_text" as const, text: "What's your job title?" },
        hint: { type: "plain_text" as const, text: "Used to pick the angle and voice of your posts." },
        element: {
          type: "plain_text_input" as const,
          action_id: "role_title_input",
          max_length: MAX_CUSTOM_TITLE_CHARS,
          placeholder: { type: "plain_text" as const, text: "e.g. Zoho CRM Consultant, Data Analyst, CFO" },
        },
      },
    ],
  };
}

app.action("select_role", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const action = payload.actions[0];
  const roleId = action.selected_option?.value as string | undefined;
  const ctx: RoleChoiceContext = {
    ...parseRolePickerBlockId(action.block_id as string),
    responseUrl: payload.response_url,
  };
  const user = payload.user.id as string;
  if (!roleId || !findRole(roleId)) return;

  if (roleId === "other") {
    // trigger_id is only valid for 3 seconds, so the modal opens straight away.
    waitUntil(
      client.views.open({ trigger_id: payload.trigger_id, view: customRoleModal(ctx) }).catch((err: any) => {
        console.error("Couldn't open the custom role modal:", err);
      })
    );
    return;
  }

  waitUntil(applyRoleChoice(client, user, roleId as RoleId, undefined, ctx));
});

app.view("role_custom_modal", async ({ ack, body, view, client }) => {
  const title = (view.state.values.role_title_block?.role_title_input?.value ?? "").trim();
  if (!title) {
    await ack({ response_action: "errors", errors: { role_title_block: "Type your job title." } });
    return;
  }
  await ack();

  let ctx: RoleChoiceContext = {};
  try {
    ctx = JSON.parse(view.private_metadata || "{}");
  } catch {
    // Nothing to resume or update; the role itself still saves.
  }
  waitUntil(applyRoleChoice(client, body.user.id, "other", title, ctx));
});

// "Change role" on the post-type picker: opens the role picker for the person who asked for the
// post, and redraws the post types once they choose.
app.action("change_role_from_style", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const pendingId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(
    (async () => {
      const pending = await getPendingRequest(pendingId);
      if (!pending) {
        await client.chat.update({ channel, ts: messageTs, text: "This request expired — ask me to create a post again.", blocks: [] });
        return;
      }
      if (!(await ensureOwner(client, channel, actor, pending.requestedBy, pending.threadTs))) return;

      const current = await getUserRole(actor);
      const intro = current
        ? `You're posting as *${current.label}*. Pick another role and I'll update the post types for this post.`
        : "Pick your role, and I'll update the post types for this post.";
      await sendRolePicker(client, channel, actor, pending.threadTs, intro, undefined, { pendingId, channel, ts: messageTs });
    })().catch((err) => console.error("Opening the role picker from the post type picker failed:", err))
  );
});

app.action("skip_role", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const user = payload.user.id as string;
  const resumeId = payload.actions[0].value as string;

  waitUntil(
    (async () => {
      await markRoleSkipped(user);
      await replaceEphemeral(payload.response_url, `Skipped. I'll write without a role for now. Say "${config.roleTriggerPhrase}" any time to set one.`);
      const shownAt = Date.now();
      await Promise.all([resumeAfterRole(client, user, resumeId), deleteEphemeralAfterDelay(payload.response_url, shownAt)]);
    })().catch((err) => console.error("Skipping role failed:", err))
  );
});

// Bolt sends the required HTTP 200 for events as soon as the payload is verified,
// before this listener runs — so everything below is already "after the response"
// and must be wrapped in waitUntil() to survive on a serverless function. Same
// reasoning applies to every action handler below, right after ack().
app.message(async ({ message, client }) => {
  const msg = message as any;
  if (msg.subtype || !msg.text || msg.bot_id) return;
  if (msg.channel !== config.slackChannelId) return; // only listen in the configured channel

  waitUntil(routeMessage(msg, client));
});

// Checked in priority order: fresh "content calendar" / "edit post" triggers, then whether
// this message answers a pending question from either of those flows, then "create a post".
async function routeMessage(msg: any, client: any) {
  // Disconnect first — "disconnect linkedin" also contains "connect linkedin".
  if (DISCONNECT_TRIGGER.test(msg.text)) {
    await handleDisconnect(msg, client);
    return;
  }

  if (CONNECT_TRIGGER.test(msg.text)) {
    await handleConnect(msg, client);
    return;
  }

  if (CALENDAR_TRIGGER.test(msg.text)) {
    await handleCalendarTrigger(msg, client);
    return;
  }

  if (EDIT_TRIGGER.test(msg.text)) {
    await handleEditTrigger(msg, client);
    return;
  }

  if (msg.thread_ts) {
    const awaitingTopic = await getAwaitingCalendarTopic(msg.channel, msg.thread_ts);
    if (awaitingTopic && awaitingTopic.requestedBy === msg.user) {
      await deleteAwaitingCalendarTopic(msg.channel, msg.thread_ts);
      await handleCalendarTopicProvided(awaitingTopic, msg.text, client);
      return;
    }

    const awaitingEdit = await getAwaitingPostEditFeedback(msg.channel, msg.thread_ts);
    if (awaitingEdit && awaitingEdit.requestedBy === msg.user) {
      await deleteAwaitingPostEditFeedback(msg.channel, msg.thread_ts);
      await handlePostEditFeedbackProvided(awaitingEdit, msg.text, client);
      return;
    }
  }

  // After the pending-answer checks, so a reply like "my role in this was..." still answers
  // the question it was meant for, and never when it's really "create a post about my role...".
  if (ROLE_TRIGGER.test(msg.text) && !TRIGGER.test(msg.text)) {
    await handleRoleCommand(msg, client);
    return;
  }

  if (TRIGGER.test(msg.text)) {
    await handleTrigger(msg, client);
  }
}

async function handleCalendarTrigger(msg: any, client: any) {
  const threadTs = msg.thread_ts || msg.ts;

  try {
    if (!(await requireLinkedInAccount(client, msg.channel, msg.user, msg.thread_ts))) return;
    if (!(await ensureRoleChosen(msg, client))) return;

    await saveAwaitingCalendarTopic({
      channel: msg.channel,
      threadTs,
      requestedBy: msg.user,
      createdAt: Date.now(),
    });

    await client.chat.postMessage({
      channel: msg.channel,
      thread_ts: threadTs,
      text: "What topic should this content calendar be about?",
    });
  } catch (err: any) {
    console.error(err);
    await client.chat.postMessage({ channel: msg.channel, thread_ts: threadTs, text: `Something went wrong: ${err.message}` });
  }
}

async function handleCalendarTopicProvided(awaiting: AwaitingCalendarTopic, topic: string, client: any) {
  try {
    const pendingId = randomUUID();
    await savePendingRequest({
      id: pendingId,
      topic,
      channel: awaiting.channel,
      threadTs: awaiting.threadTs,
      requestedBy: awaiting.requestedBy,
      createdAt: Date.now(),
    });

    const role = await getUserRole(awaiting.requestedBy);
    await client.chat.postMessage({
      channel: awaiting.channel,
      thread_ts: awaiting.threadTs,
      text: "Pick a content style, which days to post, and what time — then generate the calendar.",
      blocks: calendarFormBlocks(pendingId, postTypesFor(role)),
    });
  } catch (err: any) {
    console.error(err);
    await client.chat.postMessage({ channel: awaiting.channel, thread_ts: awaiting.threadTs, text: `Something went wrong: ${err.message}` });
  }
}

app.action("calendar_generate_submit", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const pendingId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;
  const values = payload.state?.values ?? {};

  waitUntil(handleGenerateCalendar(pendingId, values, channel, messageTs, actor, client));
});

async function handleGenerateCalendar(pendingId: string, values: any, channel: string, messageTs: string, actor: string, client: any) {
  const pending = await getPendingRequest(pendingId);
  if (!pending) {
    await client.chat.update({ channel, ts: messageTs, text: "This request expired — ask me for a content calendar again.", blocks: [] });
    return;
  }

  if (!(await ensureOwner(client, channel, actor, pending.requestedBy, pending.threadTs))) return;

  // Each field lives under its own block_id (section accessories, not one shared actions
  // block), so state.values is keyed per-field rather than all under one block.
  const contentStyle = values.calendar_style_block?.calendar_style_select?.selected_option?.value as ContentStyle | undefined;
  const weekdays: number[] = (values.calendar_weekday_block?.calendar_weekday_select?.selected_options ?? []).map((o: any) => Number(o.value));
  const timeHHMM = values.calendar_time_block?.calendar_time_picker?.selected_time as string | undefined;
  const durationValue = values.calendar_duration_block?.calendar_duration_select?.selected_option?.value as string | undefined;
  const durationDays = CALENDAR_DURATIONS.find((d) => d.duration === durationValue)?.days;

  if (!contentStyle || weekdays.length === 0 || !timeHHMM || !durationDays) {
    await client.chat.postMessage({
      channel,
      thread_ts: pending.threadTs,
      text: "Please pick a content style, at least one day, a time, and weekly/monthly, then click Generate Calendar again.",
    });
    return;
  }

  await client.chat.update({ channel, ts: messageTs, text: "Building your content calendar… :writing_hand:", blocks: [] });

  try {
    const userInfo = await client.users.info({ user: pending.requestedBy });
    const tzOffsetSeconds: number = userInfo.user?.tz_offset ?? 0;

    const role = await getUserRole(pending.requestedBy);
    const pillars = await buildCalendarPillars(pending.topic, contentStyle, weekdays, durationDays, timeHHMM, tzOffsetSeconds, role);

    const reviewId = randomUUID();
    await saveCalendarReview({
      id: reviewId,
      topic: pending.topic,
      contentStyle,
      weekdays,
      timeHHMM,
      tzOffsetSeconds,
      durationDays,
      pillars,
      channel,
      threadTs: pending.threadTs,
      requestedBy: pending.requestedBy,
      createdAt: Date.now(),
    });
    await deletePendingRequest(pendingId);

    await client.chat.update({
      channel,
      ts: messageTs,
      text: calendarSummaryText(pending.topic, contentStyle, durationDays, pillars, tzOffsetSeconds, role),
      blocks: calendarReviewBlocks(reviewId, calendarGridText(pillars, tzOffsetSeconds), calendarSummaryText(pending.topic, contentStyle, durationDays, pillars, tzOffsetSeconds, role)),
    });
  } catch (err: any) {
    console.error(err);
    await client.chat.update({ channel, ts: messageTs, text: `Something went wrong building the calendar: ${err.message}`, blocks: [] });
  }
}

// Computes the exact weekday slots within the chosen weekly/monthly window, then asks the
// LLM for exactly that many posts — the schedule (not the model) decides the post count, so
// the calendar always comes out fully and evenly filled for the window the user picked.
async function buildCalendarPillars(
  topic: string,
  contentStyle: ContentStyle,
  weekdays: number[],
  durationDays: number,
  timeHHMM: string,
  tzOffsetSeconds: number,
  role?: RoleProfile
): Promise<CalendarPillar[]> {
  const dates = scheduledDatesInWindow(weekdays, durationDays, timeHHMM, tzOffsetSeconds);
  const rawPillars = await generateContentPillars(topic, contentStyle, dates.length, role);
  // Defensive: models don't always return the exact count asked for — pair up only what
  // both arrays actually have rather than crashing on an index past either end.
  const count = Math.min(rawPillars.length, dates.length);
  return rawPillars.slice(0, count).map((p, i) => ({ ...p, scheduledAt: dates[i] }));
}

app.action("approve_calendar", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const reviewId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleApproveCalendar(reviewId, channel, messageTs, actor, client));
});

async function handleApproveCalendar(reviewId: string, channel: string, messageTs: string, actor: string, client: any) {
  const review = await getCalendarReview(reviewId);
  if (!review) {
    await client.chat.update({ channel, ts: messageTs, text: "This calendar expired — ask me for a content calendar again.", blocks: [] });
    return;
  }

  if (!(await ensureOwner(client, channel, actor, review.requestedBy, review.threadTs))) return;

  await client.chat.update({ channel, ts: messageTs, text: "Scheduling…", blocks: [] });

  try {
    await scheduleCalendarEntries(review.pillars, {
      contentStyle: review.contentStyle,
      channel: review.channel,
      threadTs: review.threadTs,
      requestedBy: review.requestedBy,
    });
    await deleteCalendarReview(reviewId);

    const first = formatScheduledDate(review.pillars[0].scheduledAt, review.tzOffsetSeconds);
    const last = formatScheduledDate(review.pillars[review.pillars.length - 1].scheduledAt, review.tzOffsetSeconds);
    await client.chat.update({
      channel,
      ts: messageTs,
      text: `✅ Scheduled ${review.pillars.length} posts, from ${first} to ${last}. Each will be sent here for confirmation on its date.`,
      blocks: [],
    });
  } catch (err: any) {
    console.error(err);
    await client.chat.update({ channel, ts: messageTs, text: `❌ Failed to schedule: ${err.message}`, blocks: [] });
  }
}

app.action("regenerate_calendar", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const reviewId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleRegenerateCalendar(reviewId, channel, messageTs, actor, client));
});

async function handleRegenerateCalendar(reviewId: string, channel: string, messageTs: string, actor: string, client: any) {
  const review = await getCalendarReview(reviewId);
  if (!review) {
    await client.chat.update({ channel, ts: messageTs, text: "This calendar expired — ask me for a content calendar again.", blocks: [] });
    return;
  }

  if (!(await ensureOwner(client, channel, actor, review.requestedBy, review.threadTs))) return;

  await client.chat.update({ channel, ts: messageTs, text: "Regenerating the calendar… :writing_hand:", blocks: [] });

  try {
    const role = await getUserRole(review.requestedBy);
    const pillars = await buildCalendarPillars(review.topic, review.contentStyle, review.weekdays, review.durationDays, review.timeHHMM, review.tzOffsetSeconds, role);

    await saveCalendarReview({ ...review, pillars });

    await client.chat.update({
      channel,
      ts: messageTs,
      text: calendarSummaryText(review.topic, review.contentStyle, review.durationDays, pillars, review.tzOffsetSeconds, role),
      blocks: calendarReviewBlocks(reviewId, calendarGridText(pillars, review.tzOffsetSeconds), calendarSummaryText(review.topic, review.contentStyle, review.durationDays, pillars, review.tzOffsetSeconds, role)),
    });
  } catch (err: any) {
    console.error(err);
    await client.chat.update({ channel, ts: messageTs, text: `❌ Failed to regenerate: ${err.message}`, blocks: [] });
  }
}

app.action("dismiss_calendar", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const reviewId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleDismissCalendar(reviewId, channel, messageTs, actor, client));
});

async function handleDismissCalendar(reviewId: string, channel: string, messageTs: string, actor: string, client: any) {
  const review = await getCalendarReview(reviewId);
  if (review && !(await ensureOwner(client, channel, actor, review.requestedBy, review.threadTs))) return;
  await deleteCalendarReview(reviewId);
  await client.chat.update({ channel, ts: messageTs, text: "🗑️ Calendar discarded — nothing was scheduled.", blocks: [] });
}

// ---- Edit an already-published post ----

const EDIT_POST_PICKER_LIMIT = 10; // how many recent posts to offer, out of the full history

function truncateForOption(text: string, maxLength: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength - 1)}…` : singleLine;
}

function formatPublishedDate(epochMs: number): string {
  const d = new Date(epochMs);
  return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function editPostPickerBlocks(threadTs: string, owner: string, posts: PublishedPost[]) {
  return [
    {
      type: "section" as const,
      block_id: "edit_post_picker",
      text: { type: "mrkdwn" as const, text: "Which post would you like to edit?" },
      accessory: {
        type: "static_select" as const,
        action_id: "edit_post_select",
        placeholder: { type: "plain_text" as const, text: "Choose a post" },
        // plain_text option labels are capped at 75 chars by Slack — leave room for the date prefix.
        // The thread's own root ts is encoded into the value (not re-derived later from
        // payload.message.thread_ts) — that field isn't reliably present on every message,
        // so relying on it silently breaks the "reply to answer" step further down the flow.
        // The owner is encoded too: the list is their posts, so only they may pick from it.
        options: posts.map((p) => ({
          text: { type: "plain_text" as const, text: `${formatPublishedDate(p.publishedAt)} · ${truncateForOption(p.text, 60)}` },
          value: `${threadTs}|${owner}|${p.urn}`,
        })),
      },
    },
  ];
}

// When a message has `blocks`, Slack renders those as the body and the `text` param becomes
// only a fallback for notifications/screen readers — it's never shown. The proposed text
// has to be its own section block, not just passed as `text` alongside the buttons.
function postEditReviewBlocks(reviewId: string, summaryText: string) {
  return [
    { type: "section" as const, text: { type: "mrkdwn" as const, text: summaryText } },
    {
      type: "actions" as const,
      block_id: "post_edit_review_actions",
      elements: [
        { type: "button" as const, text: { type: "plain_text" as const, text: "✅ Apply Update" }, style: "primary" as const, action_id: "apply_post_edit", value: reviewId },
        { type: "button" as const, text: { type: "plain_text" as const, text: "🔄 Revise Again" }, action_id: "revise_post_edit_again", value: reviewId },
        { type: "button" as const, text: { type: "plain_text" as const, text: "🗑️ Cancel" }, style: "danger" as const, action_id: "cancel_post_edit", value: reviewId },
      ],
    },
  ];
}

async function handleEditTrigger(msg: any, client: any) {
  const threadTs = msg.thread_ts || msg.ts;

  try {
    if (!(await requireLinkedInAccount(client, msg.channel, msg.user, msg.thread_ts))) return;
    if (!(await ensureRoleChosen(msg, client))) return;

    const posts = await listPublishedPosts(msg.user, EDIT_POST_PICKER_LIMIT);
    if (posts.length === 0) {
      await client.chat.postMessage({ channel: msg.channel, thread_ts: threadTs, text: `<@${msg.user}>, I haven't posted anything to your LinkedIn yet, so there's nothing to edit.` });
      return;
    }

    await client.chat.postMessage({
      channel: msg.channel,
      thread_ts: threadTs,
      text: "Which post would you like to edit?",
      blocks: editPostPickerBlocks(threadTs, msg.user, posts),
    });
  } catch (err: any) {
    console.error(err);
    await client.chat.postMessage({ channel: msg.channel, thread_ts: threadTs, text: `Something went wrong: ${err.message}` });
  }
}

app.action("edit_post_select", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const [threadTs, owner, urn] = (payload.actions[0].selected_option.value as string).split("|");
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleEditPostSelected(urn, channel, messageTs, threadTs, owner, actor, client));
});

async function handleEditPostSelected(urn: string, channel: string, messageTs: string, threadTs: string, requestedBy: string, actor: string, client: any) {
  try {
    if (!(await ensureOwner(client, channel, actor, requestedBy, threadTs))) return;

    const posts = await listPublishedPosts(requestedBy, EDIT_POST_PICKER_LIMIT);
    const post = posts.find((p) => p.urn === urn);
    if (!post) {
      await client.chat.update({ channel, ts: messageTs, text: "That post is no longer in the recent history — ask me to edit a post again.", blocks: [] });
      return;
    }

    await saveAwaitingPostEditFeedback({ channel, threadTs, requestedBy, urn, previousText: post.text, createdAt: Date.now() });

    await client.chat.update({ channel, ts: messageTs, text: `Selected: "${truncateForOption(post.text, 80)}"`, blocks: [] });
    await client.chat.postMessage({ channel, thread_ts: threadTs, text: "What would you like to change about this post? Reply in this thread." });
  } catch (err: any) {
    console.error(err);
    await client.chat.update({ channel, ts: messageTs, text: `Something went wrong: ${err.message}`, blocks: [] });
  }
}

async function handlePostEditFeedbackProvided(awaiting: AwaitingPostEditFeedback, instruction: string, client: any) {
  try {
    await client.chat.postMessage({ channel: awaiting.channel, thread_ts: awaiting.threadTs, text: "Revising… :writing_hand:" });

    const role = await getUserRole(awaiting.requestedBy);
    const { postText, sources } = await revisePublishedPost(awaiting.previousText, instruction, role);

    const reviewId = randomUUID();
    await savePostEditReview({
      id: reviewId,
      urn: awaiting.urn,
      previousText: awaiting.previousText,
      proposedText: postText,
      sources,
      channel: awaiting.channel,
      threadTs: awaiting.threadTs,
      requestedBy: awaiting.requestedBy,
      createdAt: Date.now(),
    });

    const summaryText = `*Proposed update:*\n\n${postText}${formatSourcesBlock(sources)}`;
    await client.chat.postMessage({
      channel: awaiting.channel,
      thread_ts: awaiting.threadTs,
      text: summaryText,
      blocks: postEditReviewBlocks(reviewId, summaryText),
    });
  } catch (err: any) {
    console.error(err);
    await client.chat.postMessage({ channel: awaiting.channel, thread_ts: awaiting.threadTs, text: `Something went wrong revising the post: ${err.message}` });
  }
}

app.action("apply_post_edit", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const reviewId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleApplyPostEdit(reviewId, channel, messageTs, actor, client));
});

async function handleApplyPostEdit(reviewId: string, channel: string, messageTs: string, actor: string, client: any) {
  const review = await getPostEditReview(reviewId);
  if (!review) {
    await client.chat.update({ channel, ts: messageTs, text: "This edit expired — ask me to edit a post again.", blocks: [] });
    return;
  }

  if (!(await ensureOwner(client, channel, actor, review.requestedBy, review.threadTs))) return;

  const account = await requireLinkedInAccount(client, channel, review.requestedBy, review.threadTs);
  if (!account) return;

  await client.chat.update({ channel, ts: messageTs, text: "Updating the live post…", blocks: [] });

  try {
    await updatePost(account, review.urn, review.proposedText);
    await recordPublishedPost(review.requestedBy, { urn: review.urn, text: review.proposedText, publishedAt: Date.now() });
    await deletePostEditReview(reviewId);

    await client.chat.update({ channel, ts: messageTs, text: "✅ Post updated on LinkedIn.", blocks: [] });
  } catch (err: any) {
    console.error(err);
    await client.chat.update({ channel, ts: messageTs, text: `❌ Failed to update the post: ${err.message}`, blocks: [] });
  }
}

app.action("revise_post_edit_again", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const reviewId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleRevisePostEditAgain(reviewId, channel, messageTs, actor, client));
});

async function handleRevisePostEditAgain(reviewId: string, channel: string, messageTs: string, actor: string, client: any) {
  const review = await getPostEditReview(reviewId);
  if (!review) {
    await client.chat.update({ channel, ts: messageTs, text: "This edit expired — ask me to edit a post again.", blocks: [] });
    return;
  }

  if (!(await ensureOwner(client, channel, actor, review.requestedBy, review.threadTs))) return;

  await client.chat.update({ channel, ts: messageTs, text: "What would you like to change this time? Reply in this thread.", blocks: [] });

  // Continue from the latest proposal, not the original, so successive revisions compound.
  await saveAwaitingPostEditFeedback({
    channel: review.channel,
    threadTs: review.threadTs,
    requestedBy: review.requestedBy,
    urn: review.urn,
    previousText: review.proposedText,
    createdAt: Date.now(),
  });
  await deletePostEditReview(reviewId);
}

app.action("cancel_post_edit", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const reviewId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleCancelPostEdit(reviewId, channel, messageTs, actor, client));
});

async function handleCancelPostEdit(reviewId: string, channel: string, messageTs: string, actor: string, client: any) {
  const review = await getPostEditReview(reviewId);
  if (review && !(await ensureOwner(client, channel, actor, review.requestedBy, review.threadTs))) return;
  await deletePostEditReview(reviewId);
  await client.chat.update({ channel, ts: messageTs, text: "🗑️ Edit cancelled — the live post was not changed.", blocks: [] });
}

async function handleTrigger(msg: any, client: any) {
  const topic = msg.text.replace(TRIGGER, "").trim().replace(LEADING_CONNECTOR, "").trim() || msg.text;
  const threadTs = msg.thread_ts || msg.ts;

  try {
    if (!(await requireLinkedInAccount(client, msg.channel, msg.user, msg.thread_ts))) return;
    if (!(await ensureRoleChosen(msg, client))) return;

    let threadContext: string | undefined;
    if (msg.thread_ts) {
      const replies = await client.conversations.replies({ channel: msg.channel, ts: msg.thread_ts, limit: 20 });
      threadContext = (replies.messages ?? [])
        .filter((m: any) => m.ts !== msg.ts && m.text)
        .map((m: any) => m.text)
        .join("\n");
    }

    const pendingId = randomUUID();
    await savePendingRequest({
      id: pendingId,
      topic,
      threadContext,
      channel: msg.channel,
      threadTs,
      requestedBy: msg.user,
      createdAt: Date.now(),
    });

    const role = await getUserRole(msg.user);
    await client.chat.postMessage({
      channel: msg.channel,
      thread_ts: threadTs,
      text: stylePromptText(role),
      blocks: styleBlocks(pendingId, postTypesFor(role), role),
    });
  } catch (err: any) {
    console.error(err);
    await client.chat.postMessage({ channel: msg.channel, thread_ts: threadTs, text: `Something went wrong: ${err.message}` });
  }
}

app.action(/^style_.+$/, async ({ ack, action, body, client }) => {
  await ack();
  const contentStyle = (action as any).action_id.replace(/^style_/, "") as ContentStyle;
  const payload = body as any;
  const pendingId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleStyleSelected(contentStyle, pendingId, channel, messageTs, actor, client));
});

// Renders web search citations (see GeneratedPost.sources in postWriter.ts) as a Slack
// mrkdwn block appended below the draft text — "" when empty (no search used, or a
// provider other than Anthropic, the only one wired up for search here).
function formatSourcesBlock(sources: { url: string; title: string }[]): string {
  if (sources.length === 0) return "";
  const lines = sources.map((s) => `• <${s.url}|${s.title}>`);
  return `\n\n*Sources used:*\n${lines.join("\n")}`;
}

// Slack can only render an image in a thread from bytes it holds itself, so the poster is
// uploaded to Slack as a file. That needs the files:write scope — and since a poster the
// reviewer can't see is still a perfectly valid poster, a failure here is reported in the
// thread rather than allowed to fail the draft.
async function previewPosterInSlack(client: any, poster: PostImage, channel: string, threadTs: string): Promise<void> {
  try {
    await client.files.uploadV2({
      channel_id: channel,
      thread_ts: threadTs,
      file: poster.bytes,
      filename: `linkedin-poster.${poster.mimeType === "image/jpeg" ? "jpg" : "png"}`,
      title: poster.headline,
      initial_comment: `*Poster:* ${poster.headline}\n_Alt text:_ ${poster.altText}`,
    });
  } catch (err: any) {
    console.error("Failed to preview the poster in Slack:", err);
    await client.chat.postMessage({
      channel,
      thread_ts: threadTs,
      text: `🖼️ Poster designed ("${poster.headline}") but it couldn't be previewed here: ${err.message}\nAdd the *files:write* scope to the Slack app to see posters before they go out.`,
    });
  }
}

// Designs a poster for a draft, uploads it to LinkedIn immediately, and previews it in the
// Slack thread. Uploading now rather than at publish time means the image bytes never have
// to be parked anywhere between serverless invocations — the draft carries only the
// resulting image URN, and whoever approves it is approving the exact image that goes out.
// An uploaded image that never gets attached to a post is simply an unused asset. The image is
// owned by the draft requester's LinkedIn account, since LinkedIn only lets a member attach
// images they own.
async function designPosterForDraft(client: any, requestedBy: string, postText: string, topic: string, channel: string, threadTs: string): Promise<DraftImage> {
  const account = await getLinkedInAccount(requestedBy);
  if (!account) throw new Error(`<@${requestedBy}> needs to connect LinkedIn first (say "${config.connectTriggerPhrase}"), then try the poster again`);
  const role = await getUserRole(requestedBy);
  const poster = await generatePostImage(postText, topic, role);
  const urn = await uploadImage(account, poster.bytes, poster.mimeType);
  await previewPosterInSlack(client, poster, channel, threadTs);
  return { urn, altText: poster.altText, headline: poster.headline };
}

// Generates a post and its poster, saves both as a Draft, and posts the draft text, the
// poster preview, and the approve/reject buttons to Slack. Shared by the interactive
// "create a post" flow and the QStash-triggered content-calendar publish webhook
// (api/calendar/publish.ts).
export async function createDraftAndPostConfirmation(
  client: any,
  params: { topic: string; contentStyle: ContentStyle; threadContext?: string; channel: string; threadTs: string; requestedBy: string }
): Promise<void> {
  const { topic, contentStyle, threadContext, channel, threadTs, requestedBy } = params;
  // Looked up at generation time (not when a calendar was approved), so a role change applies to
  // calendar posts that haven't been written yet.
  const role = await getUserRole(requestedBy);
  const { postText, sources } = await generatePostText(topic, contentStyle, { threadContext, role });

  const draftId = randomUUID();
  const draftMessage = await client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text: `${draftHeader(requestedBy, role)}\n\n${postText}${formatSourcesBlock(sources)}`,
  });

  // A poster failing to generate must not cost the finished post text, so the failure is
  // surfaced on the confirmation step (which offers a retry button) rather than thrown.
  let image: DraftImage | undefined;
  let imageError: string | undefined;
  if (config.postImages) {
    try {
      image = await designPosterForDraft(client, requestedBy, postText, topic, channel, threadTs);
    } catch (err: any) {
      console.error("Poster generation failed:", err);
      imageError = err.message;
    }
  }

  await saveDraft({
    id: draftId,
    text: postText,
    sources,
    image,
    topic,
    threadContext,
    contentStyle,
    messageTs: draftMessage.ts as string,
    channel,
    threadTs,
    requestedBy,
    createdAt: Date.now(),
  });

  await client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text: confirmPromptText(!!image, imageError),
    blocks: confirmBlocks(draftId, !!image, imageError),
  });
}

async function handleStyleSelected(contentStyle: ContentStyle, pendingId: string, channel: string, messageTs: string, actor: string, client: any) {
  const pending = await getPendingRequest(pendingId);
  if (!pending) {
    await client.chat.update({ channel, ts: messageTs, text: "This request expired — ask me to create a post again.", blocks: [] });
    return;
  }

  if (!(await ensureOwner(client, channel, actor, pending.requestedBy, pending.threadTs))) return;

  const styleLabel = postTypeLabel(contentStyle, await getUserRole(pending.requestedBy));
  await client.chat.update({ channel, ts: messageTs, text: `Drafting a ${styleLabel} post… :writing_hand:`, blocks: [] });

  try {
    await createDraftAndPostConfirmation(client, {
      topic: pending.topic,
      contentStyle,
      threadContext: pending.threadContext,
      channel,
      threadTs: pending.threadTs,
      requestedBy: pending.requestedBy,
    });
    await deletePendingRequest(pendingId);

    await client.chat.update({ channel, ts: messageTs, text: `Drafted as a ${styleLabel} post.`, blocks: [] });
  } catch (err: any) {
    console.error(err);
    await client.chat.update({ channel, ts: messageTs, text: `Something went wrong drafting the post: ${err.message}`, blocks: [] });
  }
}

// One handler for both approve buttons — "Text Only" is the same publish with the draft's
// poster left off, not a separate flow.
app.action(/^approve_post(_text_only)?$/, async ({ ack, action, body, client }) => {
  await ack();
  const textOnly = (action as any).action_id === "approve_post_text_only";
  const payload = body as any;
  const draftId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleApprove(draftId, channel, messageTs, actor, client, textOnly));
});

async function handleApprove(draftId: string, channel: string, messageTs: string, actor: string, client: any, textOnly: boolean) {
  const draft = await getDraft(draftId);
  if (!draft) {
    await client.chat.postMessage({ channel, thread_ts: messageTs, text: "This draft expired — ask me to create a post again." });
    return;
  }

  if (!(await ensureOwner(client, channel, actor, draft.requestedBy, draft.threadTs))) return;

  // Checked before touching the message, so the buttons stay put for a retry after connecting.
  const account = await requireLinkedInAccount(client, channel, draft.requestedBy, draft.threadTs);
  if (!account) return;

  const image = textOnly ? undefined : draft.image;
  await client.chat.update({ channel, ts: messageTs, text: image ? "Posting to LinkedIn with the poster…" : "Posting to LinkedIn…", blocks: [] });

  try {
    const urn = await publishPost(account, draft.text, image);
    await recordPublishedPost(draft.requestedBy, { urn, text: draft.text, publishedAt: Date.now() });
    await deleteDraft(draftId);
    const where = `${account.name}'s LinkedIn`;
    await client.chat.postMessage({ channel, thread_ts: messageTs, text: image ? `✅ Posted to ${where} with the poster.` : `✅ Posted to ${where}.` });
  } catch (err: any) {
    console.error(err);
    await client.chat.postMessage({ channel, thread_ts: messageTs, text: `❌ Failed to post to LinkedIn: ${err.message}` });
  }
}

app.action("regenerate_image", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const draftId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleRegenerateImage(draftId, channel, messageTs, actor, client));
});

// Designs a replacement poster for an unchanged draft. Earlier previews are deliberately
// left in the thread rather than deleted, so the reviewer can compare attempts and pick by
// clicking approve under whichever confirmation message they prefer.
async function handleRegenerateImage(draftId: string, channel: string, messageTs: string, actor: string, client: any) {
  const draft = await getDraft(draftId);
  if (!draft) {
    await client.chat.update({ channel, ts: messageTs, text: "This draft expired — ask me to create a post again.", blocks: [] });
    return;
  }

  if (!(await ensureOwner(client, channel, actor, draft.requestedBy, draft.threadTs))) return;

  await client.chat.update({ channel, ts: messageTs, text: "Designing a new poster… :art:", blocks: [] });

  let image: DraftImage | undefined;
  let imageError: string | undefined;
  try {
    image = await designPosterForDraft(client, draft.requestedBy, draft.text, draft.topic, channel, draft.threadTs);
    await updateDraftImage(draftId, image);
  } catch (err: any) {
    console.error("Poster regeneration failed:", err);
    imageError = err.message;
    // Keep whatever poster the draft already had — a failed retry shouldn't throw away a
    // usable previous attempt.
    image = draft.image;
  }

  await client.chat.update({
    channel,
    ts: messageTs,
    text: confirmPromptText(!!image, imageError),
    blocks: confirmBlocks(draftId, !!image, imageError, draft.hasCta),
  });
}

app.action("add_cta", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const draftId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleAddCta(draftId, channel, messageTs, actor, client));
});

// Closes the draft with a call to action and the Calendly link, editing the draft message in
// place. The poster is left alone: its headline is about the post's idea, not the CTA.
async function handleAddCta(draftId: string, channel: string, messageTs: string, actor: string, client: any) {
  const draft = await getDraft(draftId);
  if (!draft) {
    await client.chat.update({ channel, ts: messageTs, text: "This draft expired — ask me to create a post again.", blocks: [] });
    return;
  }

  if (!(await ensureOwner(client, channel, actor, draft.requestedBy, draft.threadTs))) return;

  await client.chat.update({ channel, ts: messageTs, text: "Adding a call to action… :calendar:", blocks: [] });

  let hasCta = !!draft.hasCta;
  let notice: string | undefined;
  try {
    const role = await getUserRole(draft.requestedBy);
    const postText = await addCallToAction(draft.text, role);
    await updateDraftText(draftId, postText, draft.sources, true);
    await client.chat.update({ channel, ts: draft.messageTs, text: `${draftHeader(draft.requestedBy, role)}

${postText}${formatSourcesBlock(draft.sources)}` });
    hasCta = true;
  } catch (err: any) {
    console.error("Adding CTA failed:", err);
    notice = `⚠️ Couldn't add the call to action: ${err.message}`;
  }

  const prompt = confirmPromptText(!!draft.image);
  await client.chat.update({
    channel,
    ts: messageTs,
    text: notice ? `${notice}

${prompt}` : prompt,
    blocks: [
      ...(notice ? [{ type: "section" as const, text: { type: "mrkdwn" as const, text: notice } }] : []),
      ...confirmBlocks(draftId, !!draft.image, undefined, hasCta),
    ],
  });
}

app.action("reject_post", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const draftId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleReject(draftId, channel, messageTs, actor, client));
});

async function handleReject(draftId: string, channel: string, messageTs: string, actor: string, client: any) {
  const draft = await getDraft(draftId);
  if (!draft) {
    await client.chat.update({ channel, ts: messageTs, text: "This draft expired — ask me to create a post again.", blocks: [] });
    return;
  }

  if (!(await ensureOwner(client, channel, actor, draft.requestedBy, draft.threadTs))) return;

  await client.chat.update({
    channel,
    ts: messageTs,
    text: "What would you like to change?",
    blocks: regenerateBlocks(draftId, refinementsFor(await getUserRole(draft.requestedBy))),
  });
}

// refine_<id> for the role-specific buttons; the old regenerate_<id> ids are still matched so
// buttons already sitting in Slack from before keep working.
app.action(/^(refine_.+|regenerate_(concise|formal|data-driven|different-angle))$/, async ({ ack, action, body, client }) => {
  await ack();
  const style = (action as any).action_id.replace(/^(refine|regenerate)_/, "") as string;
  const payload = body as any;
  const draftId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleRegenerate(style, draftId, channel, messageTs, actor, client));
});

async function handleRegenerate(style: string, draftId: string, channel: string, messageTs: string, actor: string, client: any) {
  const draft = await getDraft(draftId);
  if (!draft) {
    await client.chat.update({ channel, ts: messageTs, text: "This draft expired — ask me to create a post again.", blocks: [] });
    return;
  }

  if (!(await ensureOwner(client, channel, actor, draft.requestedBy, draft.threadTs))) return;

  await client.chat.update({ channel, ts: messageTs, text: "Regenerating… :writing_hand:", blocks: [] });

  try {
    const role = await getUserRole(draft.requestedBy);
    const option = resolveRefinement(style, role);
    if (!option) throw new Error("that rewrite option no longer exists. Press Reject again for the current ones");
    const generated = await generatePostText(draft.topic, draft.contentStyle, {
      threadContext: draft.threadContext,
      refinement: { instruction: option.instruction, previousText: joinCallToAction({ ...splitCallToAction(draft.text), cta: undefined }) },
      role,
    });
    const sources = generated.sources;
    let postText = generated.postText;
    // A CTA the user already chose carries over to the rewrite, written fresh for the new text.
    let hasCta = false;
    if (draft.hasCta && config.calendlyUrl) {
      try {
        postText = await addCallToAction(postText, role);
        hasCta = true;
      } catch (err) {
        console.error("Re-adding CTA failed:", err);
      }
    }
    await updateDraftText(draftId, postText, sources, hasCta);

    await client.chat.update({ channel, ts: draft.messageTs, text: `${draftHeader(draft.requestedBy, role)}\n\n${postText}${formatSourcesBlock(sources)}` });

    // The existing poster's headline was written for the draft that just got rewritten, so
    // it's redesigned alongside the text instead of being left to contradict it.
    let image = draft.image;
    let imageError: string | undefined;
    if (draft.image) {
      await client.chat.update({ channel, ts: messageTs, text: "Designing a matching poster… :art:", blocks: [] });
      try {
        image = await designPosterForDraft(client, draft.requestedBy, postText, draft.topic, channel, draft.threadTs);
      } catch (err: any) {
        console.error("Poster regeneration failed:", err);
        // Drop the stale poster rather than publishing one that no longer matches the text.
        image = undefined;
        imageError = err.message;
      }
      await updateDraftImage(draftId, image);
    }

    await client.chat.update({ channel, ts: messageTs, text: confirmPromptText(!!image, imageError), blocks: confirmBlocks(draftId, !!image, imageError, hasCta) });
  } catch (err: any) {
    console.error(err);
    await client.chat.update({ channel, ts: messageTs, text: `❌ Failed to regenerate: ${err.message}`, blocks: [] });
  }
}

app.action("dismiss_draft", async ({ ack, body, client }) => {
  await ack();
  const payload = body as any;
  const draftId = payload.actions[0].value as string;
  const channel = payload.channel.id as string;
  const messageTs = payload.message.ts as string;
  const actor = payload.user.id as string;

  waitUntil(handleDismiss(draftId, channel, messageTs, actor, client));
});

async function handleDismiss(draftId: string, channel: string, messageTs: string, actor: string, client: any) {
  const draft = await getDraft(draftId);
  if (draft && !(await ensureOwner(client, channel, actor, draft.requestedBy, draft.threadTs))) return;
  await deleteDraft(draftId);
  await client.chat.update({ channel, ts: messageTs, text: "🗑️ Discarded — nothing was posted to LinkedIn.", blocks: [] });
}
