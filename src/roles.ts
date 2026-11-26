import { redis } from "./store.js";

// ---- Post types and rewrite options ----
//
// What people pick after "create a post" (and in the content calendar), and the rewrite buttons
// after "Reject", both depend on the author's role. The ids are stored on drafts and scheduled
// calendar jobs, so they must stay stable once in use: rename labels freely, but don't reuse or
// change an id.

export interface PostType {
  id: string;
  label: string;
  instruction: string;
}

export interface RefinementOption {
  id: string;
  label: string;
  instruction: string;
}

/** Shown to people with no role (skipped), and the fallback when a custom role's set can't be made. */
export const GENERIC_POST_TYPES: PostType[] = [
  { id: "thought-leadership", label: "💡 Thought Leadership", instruction: "Write as a thought-leadership piece: share a clear point of view or original perspective on the topic, positioning the author as someone worth listening to in this space." },
  { id: "industry-insight", label: "📊 Industry Insight", instruction: "Write as an industry insight or analysis: surface a notable trend, pattern, or data point in the space and explain what it actually means for people working in it." },
  { id: "case-study", label: "🎯 Case Study", instruction: "Write as a case study or concrete example: walk through a specific real-world scenario, result, or lesson learned, grounded in specifics rather than generalities." },
  { id: "announcement", label: "📢 Announcement", instruction: "Write as an announcement or update: clearly state what's new or changed and why it matters to the audience, without overselling it." },
];

const CONCISE: RefinementOption = { id: "concise", label: "📐 More Concise", instruction: "Make it noticeably shorter and more concise while keeping the core message." };
const DIFFERENT_ANGLE: RefinementOption = { id: "different-angle", label: "🔀 Different Angle", instruction: "Take a completely different angle or structure than the previous draft, while staying on the same topic." };

/** Today's four rewrite buttons, for people with no role. */
export const GENERIC_REFINEMENTS: RefinementOption[] = [
  CONCISE,
  { id: "formal", label: "🎩 More Formal", instruction: "Make the tone more formal and polished — precise language, no slang or casual asides, reads like it was written by a senior professional." },
  { id: "data-driven", label: "📊 More Data-Driven", instruction: "Strengthen the post with more concrete specifics — data points, examples, or evidence — rather than general claims." },
  DIFFERENT_ANGLE,
];

/** Every role keeps these two, around its own two role-specific options. */
const SHARED_REFINEMENTS = { shorter: { ...CONCISE, label: "📐 Shorter" }, differentAngle: DIFFERENT_ANGLE };

/** How a role's posters lean. Format and palette keys are the ones in imageGen.ts. */
export interface PosterStyle {
  /** Preferred formats, best first. The art director still picks what fits the post. */
  formats: string[];
  palette: string;
  /** One line of art direction layered onto every poster for this role. */
  note: string;
}

// Each person picks the role they post as (Founder, Sales, Engineer, ...). The role decides two
// things in every prompt that writes or plans a post: the angle (what someone in that seat
// notices and cares about, and who they're talking to) and the voice (how they sound). It never
// adds facts: the prompts still forbid inventing clients, results, or experiences.
//
// Stored per Slack user with no TTL, separate from the LinkedIn connection, so it survives
// token expiry, reconnects, and "disconnect linkedin".

export type RoleId =
  | "founder"
  | "sales"
  | "marketing"
  | "consultant"
  | "engineering"
  | "product"
  | "customer-success"
  | "operations"
  | "people"
  | "other";

export interface RoleDefinition {
  id: RoleId;
  /** Shown in Slack and named in the prompt. */
  label: string;
  /** How prompts refer to the author, so sentences read naturally ("written by a product manager"). */
  person: string;
  /** Who this person is usually writing for on LinkedIn. */
  audience: string;
  /** What someone in this seat notices and writes about: the angle to look for in any topic. */
  angle: string;
  /** How they sound. */
  voice: string;
  /** 3 to 5 post types offered after "create a post" and in the content calendar. */
  postTypes: PostType[];
  /** The two role-specific rewrite buttons shown between "Shorter" and "Different Angle". */
  refinements: RefinementOption[];
  poster?: PosterStyle;
}

/**
 * The roles offered in Slack. Edit freely: add, remove, or reword. "other" must stay, since it's
 * what opens the "type your own job title" box.
 */
export const ROLES: RoleDefinition[] = [
  {
    id: "founder",
    label: "Founder / CEO",
    person: "a founder or CEO",
    audience: "other founders, executives, investors, and potential clients deciding whether to trust the company",
    angle: "the business view: strategy, market direction, bets and trade-offs, building the team, what it means for customers and the company's growth",
    voice: "confident and direct, big-picture but grounded, willing to take a clear stance and own a decision; candid about trade-offs rather than polished",
    postTypes: [
      { id: "founder.vision", label: "🧭 Vision & Strategy", instruction: "Write a vision and strategy post: where this market or space is heading, the bet the author's company is making (or would make) because of it, and why. Big-picture, but anchored in one concrete signal." },
      { id: "founder.hard-call", label: "⚖️ Hard Call", instruction: "Write about a hard decision or trade-off a company leader faces on this topic: lay out the options, what each one costs, and which way the author leans and why. Don't invent a decision the author made unless the request says so; frame it as how they'd think it through." },
      { id: "founder.building", label: "🏗️ Building the Company", instruction: "Write about building a company in light of this topic: team, hiring, culture, focus, or growth. Share the lesson a founder would draw, as a clear principle backed by reasoning." },
      { id: "founder.market-take", label: "📈 Market Take", instruction: "Write a clear, opinionated take on this news or development: what it really means for the market and for customers, where the coverage is wrong or shallow, and what the author expects to happen next." },
      { id: "founder.company-news", label: "📢 Company News", instruction: "Write a company announcement from the founder: what's new (a launch, milestone, hire, or partnership), why it matters to customers, and what it says about where the company is going. Proud but understated, no hype." },
    ],
    refinements: [
      { id: "founder.bolder", label: "🎯 Bolder Stance", instruction: "Take a firmer, more decisive position. Cut the hedging, state the view plainly, and back it with one strong reason." },
      { id: "founder.reflective", label: "🪞 More Reflective", instruction: "Make it more reflective and personal in tone: what this makes the author think about, what they're weighing, and what they're still unsure about. Don't invent personal stories." },
    ],
    poster: { formats: ["statement", "editorial", "contrast"], palette: "navy", note: "Bold, confident, business-magazine-cover feel: one big typographic statement with lots of negative space." },
  },
  {
    id: "sales",
    label: "Sales / Business Development",
    person: "someone in sales or business development",
    audience: "buyers and decision makers at prospective clients, plus other sales professionals",
    angle: "the buyer's world: the problem a customer is actually trying to solve, what changes their decision, objections, cost and ROI, and what a deal looks like in practice",
    voice: "warm, practical, and customer-focused; talks about the buyer's problems more than the product; never pushy or salesy",
    postTypes: [
      { id: "sales.buyer-problem", label: "🎯 Buyer Problem", instruction: "Write about the real problem buyers are trying to solve on this topic: what they ask for, what they actually need, and why the gap matters when they're deciding. Speak to the buyer, not about the product." },
      { id: "sales.objection", label: "🛡️ Objection, Answered", instruction: "Write about one common objection or hesitation buyers have on this topic. State it fairly, then give an honest, practical answer, including when the objection is actually right." },
      { id: "sales.cost-value", label: "💰 Cost vs Value", instruction: "Write about what this really costs a buyer (money, time, effort, risk) compared with the value it brings, so a decision maker can judge it. Use only figures from the research or the request." },
      { id: "sales.deal-lesson", label: "🤝 Deal Lesson", instruction: "Write about what tends to win or lose deals around this topic: the questions buyers ask, the moments that change their mind, the mistakes sellers make. Frame it as observation, not an invented deal story." },
    ],
    refinements: [
      { id: "sales.buyer-focused", label: "🙋 More Buyer-Focused", instruction: "Rewrite it around the buyer: their problem, their decision, and what they get. Less about the product or the seller." },
      { id: "sales.less-salesy", label: "🧊 Less Salesy", instruction: "Remove anything that sounds like a pitch: no selling, no urgency, no product push. Make it read as helpful advice from someone who knows the buyer's world." },
    ],
    poster: { formats: ["contrast", "stat", "misconception"], palette: "clean", note: "Clean and persuasive: a clear before/after, cost-versus-value, or one key number the buyer cares about." },
  },
  {
    id: "marketing",
    label: "Marketing",
    person: "a marketer",
    audience: "marketers, brand and growth leaders, and the customers the brand is trying to reach",
    angle: "how this affects positioning, audience behaviour, messaging, channels, demand, and what customers actually respond to",
    voice: "curious and audience-aware, clear and lively without hype; explains the 'why people care' behind a trend",
    postTypes: [
      { id: "marketing.trend", label: "📣 Trend Breakdown", instruction: "Write a breakdown of a shift in audience behaviour, channels, or platforms related to this topic: what's changing, why, and what marketers should do about it." },
      { id: "marketing.why-people-buy", label: "🧠 Why People Buy", instruction: "Write about the psychology behind a buying or engagement decision related to this topic: what actually moves people, and what that means for how brands should show up." },
      { id: "marketing.messaging", label: "✍️ Messaging Teardown", instruction: "Write a teardown of how this topic, product, or launch is being positioned or messaged: what lands, what doesn't, and how the author would say it instead." },
      { id: "marketing.campaign-insight", label: "📊 Campaign Insight", instruction: "Write about a lesson on what performs (or flops) in marketing around this topic, grounded in a concrete example from the research. Don't invent campaign results for the author." },
    ],
    refinements: [
      { id: "marketing.punchier", label: "⚡ Punchier Hook", instruction: "Make the opening two lines much sharper and more scroll-stopping (with substance, not clickbait), and tighten the rest to match." },
      { id: "marketing.storytelling", label: "🎨 More Storytelling", instruction: "Give it more narrative shape: a clear scene, tension, and payoff built from the facts available. Don't invent personal experiences." },
    ],
    poster: { formats: ["editorial", "statement", "contrast"], palette: "paper", note: "Expressive and creative: a striking editorial illustration with a vivid accent colour, still clean and premium." },
  },
  {
    id: "consultant",
    label: "Consultant / Solutions Architect",
    person: "a consultant or solutions architect",
    audience: "business and IT leaders evaluating or rolling out systems, and fellow consultants",
    angle: "implementation reality: requirements, integration, process change, adoption, common pitfalls, and what separates a project that works from one that stalls",
    voice: "advisory and measured, explains the reasoning behind a recommendation, pragmatic about constraints; sounds like a trusted adviser",
    postTypes: [
      { id: "consultant.implementation", label: "🧩 Implementation Reality", instruction: "Write about what really happens when organisations roll this out: requirements, integration, process change, adoption, and where projects stall. Practical, beyond the demo." },
      { id: "consultant.pitfall", label: "⚠️ Common Pitfall", instruction: "Write about one common mistake teams make with this, why it happens, what it costs them, and how to avoid it." },
      { id: "consultant.framework", label: "🗺️ Framework / How-To", instruction: "Write a practical framework or step-by-step approach for tackling this: 3 to 5 clear steps a team could actually follow, each with the reason it matters." },
      { id: "consultant.compare", label: "⚖️ Option A vs B", instruction: "Write a fair comparison of two tools, approaches, or options related to this topic: when each one fits, the trade-offs, and how the author would choose." },
    ],
    refinements: [
      { id: "consultant.practical", label: "🛠️ More Practical Steps", instruction: "Make it more actionable: concrete steps, checks, or decisions a reader could apply this week." },
      { id: "consultant.advisory", label: "🎓 More Advisory", instruction: "Make it read more like advice from a trusted adviser: explain the reasoning behind the recommendation and when it would change." },
    ],
    poster: { formats: ["framework", "contrast", "misconception"], palette: "clean", note: "Structured and clear: a simple framework or comparison that looks like a premium consulting slide, not a template." },
  },
  {
    id: "engineering",
    label: "Engineer / Developer",
    person: "an engineer or developer",
    audience: "engineers, technical leads, and technically minded decision makers",
    angle: "how it actually works: architecture, APIs, performance, reliability, security, developer experience, limits, and what breaks at scale",
    voice: "precise, plain-spoken, and a little skeptical of hype; concrete about how things work and where they fall short; light on buzzwords",
    postTypes: [
      { id: "engineering.how-it-works", label: "🔧 How It Works", instruction: "Write a plain explanation of how this actually works under the hood (architecture, data flow, APIs, or mechanics) and why that matters for the people building with it." },
      { id: "engineering.tradeoff", label: "⚖️ Trade-off Breakdown", instruction: "Write about the design trade-offs involved: what you gain and what you give up (performance, cost, reliability, complexity, security), and where the author lands." },
      { id: "engineering.lessons", label: "🐛 Lessons Learned", instruction: "Write about what tends to break or surprise people with this in practice, why it happens, and how to avoid it. Frame as observations, not invented incidents." },
      { id: "engineering.tool-review", label: "🧪 Tool Review", instruction: "Write an honest technical take on this tool, release, or feature: what's genuinely good, what's missing or overhyped, and who should use it." },
    ],
    refinements: [
      { id: "engineering.technical", label: "🔬 More Technical", instruction: "Add more technical depth and precision: specific mechanisms, constraints, and terms an engineer would expect, explained briefly." },
      { id: "engineering.less-jargon", label: "🗣️ Less Jargon", instruction: "Make it understandable to non-engineers: replace jargon with plain words and explain any term that has to stay." },
    ],
    poster: { formats: ["cause-effect", "framework", "contrast"], palette: "forest", note: "Minimal and precise, like a clean technical diagram: simple shapes and lines, nothing decorative." },
  },
  {
    id: "product",
    label: "Product Manager",
    person: "a product manager",
    audience: "product people, designers, and leaders who decide what gets built",
    angle: "user problems, prioritisation, trade-offs, product decisions, adoption metrics, and what the change means for the people using it",
    voice: "thoughtful and user-centred, frames things as problems and trade-offs, comfortable saying what they'd cut",
    postTypes: [
      { id: "product.user-problem", label: "👤 User Problem", instruction: "Write about the real user need behind this topic: what users ask for, what they actually struggle with, and what that means for what should be built." },
      { id: "product.prioritisation", label: "🧮 Prioritisation Call", instruction: "Write about a prioritisation decision related to this topic: what to build first, what to cut or delay, and the reasoning and trade-offs behind it." },
      { id: "product.feature", label: "🚀 Feature Breakdown", instruction: "Write a breakdown of a product launch or feature related to this topic: what it does, the user problem it solves, and what will decide whether people actually adopt it." },
      { id: "product.metric", label: "📏 Metric That Matters", instruction: "Write about which metric or signal really tells you if this is working, why the obvious metric can mislead, and how the author would measure it." },
    ],
    refinements: [
      { id: "product.user-centred", label: "👥 More User-Centred", instruction: "Reframe it around the user: their problem, their workflow, and how this changes their day." },
      { id: "product.tradeoff", label: "⚖️ Sharper Trade-off", instruction: "Make the trade-off explicit: what's being chosen, what's being given up, and why that's the right call." },
    ],
    poster: { formats: ["contrast", "framework", "stat"], palette: "clean", note: "Clean and product-minded: a simple comparison or framework with clear hierarchy." },
  },
  {
    id: "customer-success",
    label: "Customer Success / Account Manager",
    person: "someone in customer success or account management",
    audience: "existing and future customers, and other customer-facing teams",
    angle: "what customers experience after they buy: onboarding, adoption, support, renewals, getting real value, and the gap between the pitch and daily use",
    voice: "empathetic and helpful, practical, speaks from the customer's side of the table",
    postTypes: [
      { id: "cs.onboarding", label: "🛬 Onboarding Lesson", instruction: "Write about what makes or breaks the first weeks after a customer adopts this: setup, early wins, and the mistakes that slow people down." },
      { id: "cs.adoption-gap", label: "🧗 Adoption Gap", instruction: "Write about the gap between how this is pitched and how customers actually use it day to day, and what closes that gap." },
      { id: "cs.tip", label: "💡 Customer Tip", instruction: "Write a practical, specific tip that helps customers get more value from this, explained simply enough to apply straight away." },
      { id: "cs.retention", label: "🔁 Retention Insight", instruction: "Write about why customers stay with or leave a product or service like this, and what teams can do about it before renewal time." },
    ],
    refinements: [
      { id: "cs.warmer", label: "🤗 Warmer", instruction: "Make the tone warmer and more empathetic, speaking from the customer's side of the table." },
      { id: "cs.actionable", label: "💡 More Actionable", instruction: "Add concrete tips or steps a customer could use right away." },
    ],
    poster: { formats: ["editorial", "framework", "contrast"], palette: "paper", note: "Warm and approachable: a friendly editorial illustration on a warm paper background." },
  },
  {
    id: "operations",
    label: "Operations / Project Manager",
    person: "someone in operations or project management",
    audience: "operations leaders, project and delivery managers, and teams that keep work moving",
    angle: "process, delivery, coordination, timelines, cost, risk, and what it takes to make something run smoothly day to day",
    voice: "organised, no-nonsense, and practical; focuses on how work actually gets done",
    postTypes: [
      { id: "ops.process-fix", label: "⚙️ Process Fix", instruction: "Write about a bottleneck or inefficiency related to this topic, why it happens, and a practical way to remove it." },
      { id: "ops.delivery", label: "📅 Delivery Lesson", instruction: "Write about delivering work around this topic: timelines, risks, dependencies, and coordination, and the lesson that keeps projects on track." },
      { id: "ops.how-we-run-it", label: "📋 How We Run It", instruction: "Write a practical checklist or operating rhythm for handling this well: a few clear steps or habits a team could adopt. Present it as an approach, not an invented company story." },
    ],
    refinements: [
      { id: "ops.structured", label: "📋 More Structured", instruction: "Give it a clearer structure: a short list of steps or points that's easy to scan." },
      { id: "ops.practical", label: "🎯 More Practical", instruction: "Make it more hands-on: what to actually do, in what order, and what to watch for." },
    ],
    poster: { formats: ["timeline", "framework", "cause-effect"], palette: "navy", note: "Orderly and structured: a clean timeline or step layout with strong alignment." },
  },
  {
    id: "people",
    label: "HR / Talent / People",
    person: "someone in HR, talent, or people operations",
    audience: "people leaders, managers, job seekers, and employees",
    angle: "the human side: skills, hiring, team culture, how roles and ways of working change, and what it means for people's careers",
    voice: "warm, people-first, and encouraging without being fluffy; thoughtful about how changes land on real people",
    postTypes: [
      { id: "people.skills", label: "🌱 Skills & Careers", instruction: "Write about how this topic changes the skills people need and how careers in the field are shifting, with practical advice for people navigating it." },
      { id: "people.hiring", label: "🧲 Hiring Insight", instruction: "Write about what good hiring looks like in light of this topic: what to look for, what's overrated, and what candidates should know." },
      { id: "people.culture", label: "🏢 Culture & Ways of Working", instruction: "Write about how this affects team culture and ways of working, and what managers and teams can do to make the change land well." },
      { id: "people.news", label: "🎉 People News", instruction: "Write a people-focused announcement (open roles, team milestones, or a culture initiative): what's happening, who it's for, and why it matters. Warm but not gushing." },
    ],
    refinements: [
      { id: "people.human", label: "🤝 More Human", instruction: "Make it warmer and more human: focus on how this lands on real people, in plain, kind language." },
      { id: "people.practical", label: "📌 More Practical Advice", instruction: "Add concrete advice people can act on, for managers or for job seekers." },
    ],
    poster: { formats: ["editorial", "statement", "framework"], palette: "paper", note: "Warm and people-focused editorial illustration; abstract or stylised figures only, never realistic faces." },
  },
  {
    id: "other",
    label: "Other (type your own)",
    person: "a professional in this role",
    audience: "peers in the author's field and the people they work with",
    angle: "what someone doing this job would notice first and care about most",
    voice: "an experienced professional in this role talking to peers",
    // Written for each person from the job title they type: see generateCustomRoleContent.
    postTypes: [],
    refinements: [],
  },
];

/** A person's chosen role, resolved for prompts. For "other", label is the title they typed. */
export interface RoleProfile extends RoleDefinition {
  /** True when the label is a job title the person typed themselves. */
  custom: boolean;
}

/** The post types a person is offered: their role's, or the standard four with no role. */
export function postTypesFor(role: RoleProfile | undefined): PostType[] {
  return role?.postTypes.length ? role.postTypes : GENERIC_POST_TYPES;
}

/** The rewrite buttons after "Reject": Shorter, the role's two, Different Angle. */
export function refinementsFor(role: RoleProfile | undefined): RefinementOption[] {
  if (!role?.refinements.length) return GENERIC_REFINEMENTS;
  return [SHARED_REFINEMENTS.shorter, ...role.refinements, SHARED_REFINEMENTS.differentAngle];
}

// Every built-in id, so a draft or scheduled calendar post still resolves after its author
// changes role (or a role's list is edited).
const ALL_POST_TYPES = new Map<string, PostType>([...GENERIC_POST_TYPES, ...ROLES.flatMap((r) => r.postTypes)].map((t) => [t.id, t]));
const ALL_REFINEMENTS = new Map<string, RefinementOption>([...GENERIC_REFINEMENTS, ...ROLES.flatMap((r) => r.refinements)].map((o) => [o.id, o]));

export function resolvePostType(id: string, role: RoleProfile | undefined): PostType | undefined {
  return role?.postTypes.find((t) => t.id === id) ?? ALL_POST_TYPES.get(id);
}

export function resolveRefinement(id: string, role: RoleProfile | undefined): RefinementOption | undefined {
  return role?.refinements.find((o) => o.id === id) ?? ALL_REFINEMENTS.get(id);
}

interface CustomRoleContent {
  postTypes: PostType[];
  refinements: RefinementOption[];
}

interface StoredRole {
  roleId: RoleId;
  customTitle?: string;
  /** AI-written post types and rewrite options for a typed job title, saved so they stay put. */
  customContent?: CustomRoleContent;
  setAt: number; // epoch ms
}

const roleKey = (slackUserId: string) => `user-role:${slackUserId}`;
// Set when someone presses "Skip for now" on the one-time prompt, so they aren't asked again on
// every post. They can still set one any time with the role command.
const roleSkippedKey = (slackUserId: string) => `user-role-skipped:${slackUserId}`;

export const MAX_CUSTOM_TITLE_CHARS = 60;

export function findRole(id: string): RoleDefinition | undefined {
  return ROLES.find((r) => r.id === id);
}

function resolve(stored: StoredRole): RoleProfile | undefined {
  const def = findRole(stored.roleId);
  if (!def) return undefined; // a role that was removed from ROLES since it was picked
  if (def.id === "other") {
    const title = stored.customTitle?.trim();
    if (!title) return undefined;
    return {
      ...def,
      label: title,
      person: `someone working as ${title}`,
      angle: `what someone working as ${title} would notice first and care about most in this topic`,
      voice: `an experienced ${title} talking to peers in their field`,
      // Until (or unless) a tailored set is written, the standard options stand in.
      postTypes: stored.customContent?.postTypes.length ? stored.customContent.postTypes : GENERIC_POST_TYPES,
      refinements: stored.customContent?.refinements.length ? stored.customContent.refinements : [],
      custom: true,
    };
  }
  return { ...def, custom: false };
}

export async function getUserRole(slackUserId: string): Promise<RoleProfile | undefined> {
  const stored = await redis.get<StoredRole>(roleKey(slackUserId));
  return stored ? resolve(stored) : undefined;
}

export async function setUserRole(slackUserId: string, roleId: RoleId, customTitle?: string): Promise<RoleProfile> {
  const stored: StoredRole = {
    roleId,
    ...(roleId === "other" ? { customTitle: customTitle?.trim().slice(0, MAX_CUSTOM_TITLE_CHARS) } : {}),
    setAt: Date.now(),
  };
  const profile = resolve(stored);
  if (!profile) throw new Error(roleId === "other" ? "Type a job title for your role." : `Unknown role "${roleId}".`);
  await redis.set(roleKey(slackUserId), stored);
  await redis.del(roleSkippedKey(slackUserId));
  return profile;
}

const CUSTOM_POST_TYPE_COUNT = 4;

/**
 * Writes post types and two rewrite options for a job title someone typed, and saves them with
 * their role. Returns false (leaving the standard options in place) if the model's answer can't be
 * used, so a bad generation never blocks posting.
 */
export async function generateCustomRoleContent(slackUserId: string): Promise<boolean> {
  const stored = await redis.get<StoredRole>(roleKey(slackUserId));
  const title = stored?.roleId === "other" ? stored.customTitle?.trim() : undefined;
  if (!stored || !title) return false;

  // Imported here rather than at the top: postWriter imports this module.
  const { generateFromPrompt, parseJsonFromModel } = await import("./postWriter.js");

  const examples = ROLES.filter((r) => ["sales", "engineering"].includes(r.id))
    .map((r) => `${r.label}:\n${r.postTypes.map((t) => `- ${t.label}: ${t.instruction}`).join("\n")}\nRewrite options: ${r.refinements.map((o) => o.label).join(", ")}`)
    .join("\n\n");

  const prompt = `You design the LinkedIn post menu for a Slack bot. Someone whose job title is "${title}" will
pick one of these post types before the bot writes a post on any topic they give it.

Write exactly ${CUSTOM_POST_TYPE_COUNT} post types that someone in this job would really want to write on LinkedIn. Each must
work for almost any topic, be clearly different from the others, and reflect what this job knows
and cares about. Then write exactly 2 rewrite options: ways this person would most often want a
draft changed, specific to their job (generic ones like "shorter" and "different angle" already exist).

For reference, here's how two other roles look:
${examples}

Rules:
- "label": one emoji, a space, then 2 to 4 words in Title Case. Under 28 characters in total.
- "instruction": one or two sentences telling a writer what this kind of post does. Never ask the
  writer to invent clients, results, or personal stories.
- Respond with ONLY JSON, no preamble or fences, shaped:
  {"postTypes": [{"label": "...", "instruction": "..."}], "refinements": [{"label": "...", "instruction": "..."}]}`;

  try {
    const raw = parseJsonFromModel<{ postTypes?: unknown; refinements?: unknown }>(await generateFromPrompt(prompt), "custom role options");
    const clean = (items: unknown, prefix: string, max: number) =>
      (Array.isArray(items) ? items : [])
        .filter((i: any) => typeof i?.label === "string" && i.label.trim() && typeof i?.instruction === "string" && i.instruction.trim())
        .slice(0, max)
        // Slack button text is capped at 75 characters.
        .map((i: any, n: number) => ({ id: `${prefix}.${stored.setAt}.${n}`, label: i.label.trim().slice(0, 75), instruction: i.instruction.trim() }));

    const postTypes = clean(raw.postTypes, "custom", 5);
    const refinements = clean(raw.refinements, "custom-refine", 2);
    if (postTypes.length < 3) return false;

    // Saved only if their role hasn't changed while this was being written.
    const latest = await redis.get<StoredRole>(roleKey(slackUserId));
    if (!latest || latest.setAt !== stored.setAt) return false;
    await redis.set(roleKey(slackUserId), { ...latest, customContent: { postTypes, refinements } });
    return true;
  } catch (err) {
    console.error(`Couldn't write custom post types for "${title}":`, err);
    return false;
  }
}

export async function markRoleSkipped(slackUserId: string): Promise<void> {
  await redis.set(roleSkippedKey(slackUserId), Date.now());
}

/** True when this person has neither picked a role nor pressed "Skip for now". */
export async function shouldAskForRole(slackUserId: string): Promise<boolean> {
  if (await getUserRole(slackUserId)) return false;
  return !(await redis.exists(roleSkippedKey(slackUserId)));
}

/**
 * The prompt section that adapts content and voice to the author's role. "" when no role is set,
 * so prompts read exactly as they did before roles existed.
 */
export function roleGuidance(role: RoleProfile | undefined): string {
  if (!role) return "";
  return `## The author's role
The author works as: ${role.label}. Write the post from that seat. Their role decides the angle and
the voice, not the facts.
- Who they're usually talking to: ${role.audience}.
- Angle: look at the topic the way ${role.person} would. Lead with ${role.angle}. Pick the insight that
  someone in this role is best placed to have, and skip points only a different role would care about.
- Voice: ${role.voice}. Keep it in the first person and in the author's own words, the way they'd say it
  to a peer.
- The role shapes perspective only. Don't invent an employer, seniority, team size, clients, deals,
  projects, or results, and don't open by announcing the job title ("As a ..., I..."). Mention the role
  only if it makes a sentence clearer.`;
}

/** A one-line version for prompts that edit finished text, where the full section would be noise. */
export function roleVoiceLine(role: RoleProfile | undefined): string {
  if (!role) return "";
  return `The author is ${role.person} (${role.label}). Keep the post in their voice (${role.voice}) and keep the angle ${role.person} would take.`;
}
