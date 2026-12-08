import { App, LogLevel } from "@slack/bolt";
import {
  Client,
  GatewayIntentBits,
  MessageFlags,
  REST,
  Routes,
  SlashCommandBuilder,
} from "discord.js";
import { AppError, diagnostic, safeError, type Actor } from "./types.js";
import type { Config } from "./config.js";
import type { Run, Store } from "./store.js";
import type { Assistant } from "./assistant.js";

export function identity(
  store: Store,
  config: Config,
  platform: "slack" | "discord",
  workspace: string,
  user: string,
): Actor {
  const mapping = config.identities.find(
    (i) =>
      i.platform === platform && i.workspace === workspace && i.user === user,
  );
  if (!mapping)
    throw new AppError(
      403,
      "Your account is not enrolled. Ask the bot administrator.",
    );
  return store.user(mapping.principal);
}
const chatCommands = [
  "help",
  "sources",
  "activity",
  "status",
  "stop",
  "memory",
  "remember",
  "forget",
];
function runReply(store: Store, actor: Actor, run: Run, prefix: string) {
  if (run.state !== "completed")
    return `${run.error ?? run.state}\nRun: ${run.id} · ${prefix}status ${run.id}`;
  if (!store.validSources(actor, run, false))
    throw new AppError(
      409,
      "This result contains a source that is no longer available",
    );
  const refs = JSON.parse(run.citations) as string[];
  const sources = refs
    .map((ref) => `${store.source(actor, ref, run.audience).title} [${ref}]`)
    .join(", ");
  const warning = store.validSources(actor, run)
    ? ""
    : "A source was updated since this run.\n\n";
  return `${warning}${run.answer}\n\n${sources ? "Sources: " + sources + "\n" : ""}Run: ${run.id} · ${prefix}activity ${run.id}`;
}
export async function chatCommand(
  store: Store,
  assistant: Assistant,
  actor: Actor,
  text: string,
  conversation: string,
  eventId: string,
  audience: "private" | "shared",
  queued?: (id: string) => Promise<unknown>,
  prefix = "/",
) {
  const message = text.trim();
  const bang =
    message.startsWith("!") &&
    chatCommands.includes(message.slice(1).split(/\s/)[0] ?? "");
  const command = bang ? "/" + message.slice(1) : message;
  if (command === "/help")
    return `Ask a question, or use ${prefix}sources, ${prefix}activity RUN_ID, ${prefix}status RUN_ID, ${prefix}stop [RUN_ID], ${prefix}memory, ${prefix}remember KEY=VALUE, ${prefix}forget KEY. Personal memory commands require a private conversation.`;
  if (command === "/status" || command === "/activity")
    return `Use ${prefix}${command.slice(1)} RUN_ID.`;
  if (command === "/remember") return `Use ${prefix}remember KEY=VALUE.`;
  if (command === "/forget") return `Use ${prefix}forget KEY.`;
  if (command.startsWith("/status ")) {
    const run = store.run(actor, command.slice(8).trim());
    if (run.audience !== audience)
      throw new AppError(403, "This run belongs to a different audience");
    return runReply(store, actor, run, prefix);
  }
  if (command === "/sources")
    return (
      store
        .sources(actor, audience, 30)
        .map((source) => `${source.title} · ${source.id} · ${source.scope}`)
        .join("\n") || "No documents available."
    );
  if (command.startsWith("/activity ")) {
    const run = store.run(actor, command.slice(10).trim());
    if (run.audience !== audience || !store.validSources(actor, run, false))
      throw new AppError(403, "Activity is unavailable in this conversation");
    return (
      store
        .activity(actor, run.id)
        .map((entry) => {
          const detail = JSON.parse(entry.detail);
          const target = detail.title ?? detail.tool ?? entry.source ?? "";
          return [entry.kind, target, entry.revision?.slice(0, 10)]
            .filter(Boolean)
            .join(" · ");
        })
        .join("\n") || "No activity yet."
    );
  }
  if (command === "/stop" || command.startsWith("/stop ")) {
    const found =
      command === "/stop"
        ? store.latestActiveRun(actor, conversation, audience)
        : store.run(actor, command.slice(6).trim());
    if (!found || found.audience !== audience)
      throw new AppError(404, "No matching active run in this audience");
    assistant.cancel(actor, found.id);
    return "Run cancelled.";
  }
  if (
    command === "/memory" ||
    command.startsWith("/remember ") ||
    command.startsWith("/forget ")
  ) {
    if (audience !== "private")
      throw new AppError(403, "Use a direct message for personal memory");
    if (command === "/memory")
      return (
        store
          .memories(actor)
          .map(({ key, value }) => `${key}: ${value}`)
          .join("\n") || "No saved memories."
      );
    if (command.startsWith("/forget ")) {
      store.forget(actor, command.slice(8).trim());
      return "Memory deleted.";
    }
    const pair = command.slice(10),
      index = pair.indexOf("=");
    if (index < 1 || index > 100 || pair.length - index > 2001)
      throw new AppError(
        400,
        `Use ${prefix}remember KEY=VALUE (key ≤100, value ≤2000 characters)`,
      );
    store.remember(
      actor,
      pair.slice(0, index).trim(),
      pair.slice(index + 1).trim(),
    );
    return "Memory saved.";
  }
  if (!command || command.length > 16000)
    throw new AppError(400, "Message must contain 1–16000 characters");
  const run = assistant.submit(actor, conversation, audience, command, eventId);
  if (run.state === "queued" || run.state === "running")
    await queued?.(run.id).catch((error) =>
      diagnostic("chat run acknowledgement", error),
    );
  try {
    const finished = await assistant.wait(actor, run.id);
    return runReply(store, actor, finished, prefix);
  } catch (error) {
    if (error instanceof AppError && error.status === 408)
      return `Run ${run.id} is still active or queued. Use ${prefix}status ${run.id} to check it.`;
    throw error;
  }
}
export async function startSlack(
  store: Store,
  assistant: Assistant,
  config: Config,
) {
  const app = new App({
    token: process.env.SLACK_BOT_TOKEN,
    appToken: process.env.SLACK_APP_TOKEN,
    socketMode: true,
    logLevel: LogLevel.ERROR,
  });
  // Socket Mode events arrive over Slack's authenticated connection; no unsigned webhook route.
  const handle = async (
    event: {
      user?: string;
      text?: string;
      channel: string;
      ts: string;
      thread_ts?: string;
      channel_type?: string;
      bot_id?: string;
      type?: string;
      subtype?: string;
    },
    team: string,
    eventId: string,
    botUserId?: string,
  ) => {
    if (!event.user || event.bot_id || event.subtype) return;
    const isPrivate = event.channel_type === "im";
    const reply = async (text: string) => {
      // Suppress mentions and formatting from untrusted model/tool text.
      const escaped = text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      if (isPrivate)
        await app.client.chat.postMessage({
          channel: event.channel,
          text: escaped.slice(0, 35000),
          thread_ts: event.thread_ts,
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
        });
      else
        await app.client.chat.postEphemeral({
          channel: event.channel,
          user: event.user!,
          thread_ts: event.thread_ts,
          text: escaped.slice(0, 35000),
          parse: "none",
        });
    };
    try {
      const actor = identity(store, config, "slack", team, event.user);
      const text = botUserId
        ? (event.text ?? "").replaceAll(`<@${botUserId}>`, "").trim()
        : (event.text ?? "").trim();
      await reply(
        await chatCommand(
          store,
          assistant,
          actor,
          text,
          `slack:${team}:${event.channel}:${event.thread_ts ?? (isPrivate ? "dm" : event.ts)}`,
          eventId,
          isPrivate ? "private" : "shared",
          (id) => reply(`Run ${id} queued. Use !stop ${id} to cancel.`),
          "!",
        ),
      );
    } catch (e) {
      await reply(safeError(e)).catch((error) =>
        diagnostic("Slack reply", error),
      );
    }
  };
  app.event("app_mention", async ({ event, body, context }) => {
    if (event.channel.startsWith("D")) return;
    await handle(event, body.team_id ?? "", body.event_id, context.botUserId);
  });
  app.event("message", async ({ event, body, context }) => {
    if ("channel_type" in event && event.channel_type === "im")
      await handle(event, body.team_id ?? "", body.event_id, context.botUserId);
  });
  await app.start();
  return () => app.stop();
}
export async function startDiscord(
  store: Store,
  assistant: Assistant,
  config: Config,
) {
  const token = process.env.DISCORD_TOKEN!,
    application = process.env.DISCORD_APPLICATION_ID;
  if (!application)
    throw new AppError(400, "DISCORD_APPLICATION_ID is required");
  const rest = new REST({ version: "10" }).setToken(token);
  const commands = [
    new SlashCommandBuilder()
      .setName("companion")
      .setDescription("Ask your organisation companion")
      .addStringOption((option) =>
        option
          .setName("message")
          .setDescription("Question or /help")
          .setRequired(true),
      )
      .toJSON(),
  ];
  // Only this application's named command is upserted; do not replace other commands.
  for (const command of commands)
    await rest.post(Routes.applicationCommands(application), { body: command });
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.on("interactionCreate", async (interaction) => {
    if (
      !interaction.isChatInputCommand() ||
      interaction.commandName !== "companion"
    )
      return;
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const actor = identity(
        store,
        config,
        "discord",
        interaction.guildId ?? "dm",
        interaction.user.id,
      );
      const answer = await chatCommand(
        store,
        assistant,
        actor,
        interaction.options.getString("message", true),
        `discord:${interaction.guildId ?? "dm"}:${interaction.channelId}`,
        interaction.id,
        interaction.inGuild() ? "shared" : "private",
        (id) =>
          interaction.editReply({
            content: `Run ${id} queued. Use /companion /stop ${id} to cancel.`,
            allowedMentions: { parse: [] },
          }),
        "/companion /",
      );
      await interaction.editReply({
        content: answer.slice(0, 1950),
        allowedMentions: { parse: [] },
      });
      if (answer.length > 1950)
        await interaction.followUp({
          files: [
            { attachment: Buffer.from(answer), name: "companion-answer.txt" },
          ],
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
    } catch (e) {
      if (interaction.deferred)
        await interaction
          .editReply({
            content: safeError(e),
            allowedMentions: { parse: [] },
          })
          .catch((error) => diagnostic("Discord reply", error));
      else diagnostic("Discord acknowledgement", e);
    }
  });
  client.on("error", (error) => diagnostic("Discord client", error));
  await client.login(token);
  return async () => client.destroy();
}
