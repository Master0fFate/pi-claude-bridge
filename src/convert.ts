import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImageContent, Message, TextContent, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";

export type ClaudeBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface McpToolResult {
  content: McpContent[];
  isError?: boolean;
  [key: string]: unknown;
}

const STRUCTURE_TAG = /<(\/?)(user_message|user|assistant|tool_result|tool_call|previous_conversation)\b/gi;
const USER_MESSAGE_TAG = /<(\/?)(user_message)\b/gi;
const neutralize = (text: string, tags = STRUCTURE_TAG) => text.replace(tags, "&lt;$1$2");

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const QUOTED_IMAGE_PATH = /(["'`])((?:~\/|\/)[^"'`\n]*?\.(?:png|jpe?g|gif|webp))\1/gi;
const IMAGE_PATH = /(?:^|[\s(<[=])((?:~\/|\/)(?:\\ |[^\s"'`()<>[\]])*?\.(?:png|jpe?g|gif|webp))(?=$|[\s"'`)>\],;:!?]|\.(?:\s|$))/gi;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PATH_IMAGES = 8;
export const MAX_REPLAY_IMAGES = 20;

const imageBlock = (image: ImageContent): ClaudeBlock => ({
  type: "image",
  source: { type: "base64", media_type: image.mimeType, data: image.data },
});

const expandHome = (file: string) => (file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file);

export function imagePaths(text: string): string[] {
  const found: string[] = [];
  const add = (raw: string) => {
    const file = path.resolve(expandHome(raw));
    if (!found.includes(file)) found.push(file);
  };
  for (const match of text.matchAll(QUOTED_IMAGE_PATH)) add(match[2]!);
  for (const match of text.replaceAll(QUOTED_IMAGE_PATH, " ").matchAll(IMAGE_PATH)) add(match[1]!.replaceAll("\\ ", " "));
  return found;
}

function readImage(file: string): ClaudeBlock | undefined {
  const mediaType = IMAGE_TYPES[path.extname(file).toLowerCase()];
  if (!mediaType) return undefined;
  try {
    const stats = statSync(file);
    if (!stats.isFile() || stats.size === 0 || stats.size > MAX_IMAGE_BYTES) return undefined;
    return { type: "image", source: { type: "base64", media_type: mediaType, data: readFileSync(file).toString("base64") } };
  } catch {
    return undefined;
  }
}

export function attachPathImages(blocks: ClaudeBlock[]): ClaudeBlock[] {
  const files: string[] = [];
  for (const block of blocks) {
    if (block.type !== "text") continue;
    for (const file of imagePaths(block.text)) if (!files.includes(file)) files.push(file);
  }
  const images: ClaudeBlock[] = [];
  const attached: string[] = [];
  for (const file of files) {
    if (images.length >= MAX_PATH_IMAGES) break;
    const image = readImage(file);
    if (!image) continue;
    images.push(image);
    attached.push(file);
  }
  if (!images.length) return blocks;
  return [...blocks, { type: "text", text: `Image file${attached.length > 1 ? "s" : ""} referenced above, attached: ${attached.join(", ")}` }, ...images];
}

export function userBlocks(message: UserMessage): ClaudeBlock[] {
  if (typeof message.content === "string") return message.content ? attachPathImages([{ type: "text", text: message.content }]) : [];
  return attachPathImages(message.content.map((part) => (part.type === "text" ? { type: "text", text: part.text } : imageBlock(part))));
}

export function toolResultContent(result: ToolResultMessage): McpToolResult {
  const content: McpContent[] = result.content.map((part: TextContent | ImageContent) =>
    part.type === "text" ? { type: "text", text: neutralize(part.text, USER_MESSAGE_TAG) } : { type: "image", data: part.data, mimeType: part.mimeType },
  );
  return { content: content.length ? content : [{ type: "text", text: "(no output)" }], isError: result.isError };
}

export function appendUserText(result: McpToolResult, users: UserMessage[]): McpToolResult {
  if (!users.length) return result;
  const extra = users.flatMap(userBlocks).map((block): McpContent =>
    block.type === "text"
      ? { type: "text", text: `<user_message>\n${block.text}\n</user_message>` }
      : { type: "image", data: block.source.data, mimeType: block.source.media_type },
  );
  return { ...result, content: [...result.content, ...extra] };
}

type Part = string | ImageContent;

const contentParts = (content: string | (TextContent | ImageContent)[]): Part[] =>
  typeof content === "string" ? [neutralize(content)] : content.map((part) => (part.type === "text" ? neutralize(part.text) : part));

function renderParts(message: Message): Part[] {
  switch (message.role) {
    case "user":
      return ["<user>\n", ...contentParts(message.content), "\n</user>"];
    case "assistant": {
      const parts: Part[] = [];
      for (const part of message.content) {
        if (part.type === "text") parts.push(neutralize(part.text));
        else if (part.type === "toolCall") parts.push(`<tool_call name="${part.name}" id="${part.id}">${neutralize(JSON.stringify(part.arguments))}</tool_call>`);
      }
      if (!parts.length) return [];
      return ["<assistant>\n", parts.join("\n"), "\n</assistant>"];
    }
    case "toolResult":
      return [`<tool_result name="${message.toolName}" id="${message.toolCallId}"${message.isError ? ' error="true"' : ""}>\n`, ...contentParts(message.content), "\n</tool_result>"];
    default:
      return [];
  }
}

function joinMessages(messages: Message[]): Part[] {
  const parts: Part[] = [];
  for (const message of messages) {
    const rendered = renderParts(message);
    if (!rendered.length) continue;
    if (parts.length) parts.push("\n\n");
    parts.push(...rendered);
  }
  return parts;
}

export function partsToBlocks(parts: Part[]): ClaudeBlock[] {
  const total = parts.filter((part) => typeof part !== "string").length;
  let skip = Math.max(0, total - MAX_REPLAY_IMAGES);
  const blocks: ClaudeBlock[] = [];
  let text = "";
  for (const part of parts) {
    if (typeof part === "string") {
      text += part;
      continue;
    }
    if (skip > 0) {
      skip -= 1;
      text += "[image omitted from replay: only the most recent images are kept]";
      continue;
    }
    if (text) blocks.push({ type: "text", text });
    text = "";
    blocks.push(imageBlock(part));
  }
  if (text) blocks.push({ type: "text", text });
  return blocks;
}

const latestUsers = (messages: Message[]) => {
  let split = messages.length;
  while (split > 0 && messages[split - 1]!.role === "user") split -= 1;
  return { earlier: messages.slice(0, split), latest: messages.slice(split) as UserMessage[] };
};

export function transcriptBlocks(history: Message[], latest: UserMessage[]): ClaudeBlock[] {
  const parts: Part[] = [
    "<previous_conversation>\n",
    ...joinMessages(history),
    `\n</previous_conversation>\n\nThe conversation above already happened in this session. Continue it.${latest.length ? "" : " Resume the task from where it stopped."}`,
  ];
  return [...partsToBlocks(parts), ...latest.flatMap(userBlocks)];
}

export function continuationBlocks(delta: Message[]): ClaudeBlock[] {
  const { earlier, latest } = latestUsers(delta);
  if (!earlier.length) return latest.flatMap(userBlocks);
  const lead = earlier[0]!.role === "toolResult"
    ? "The Claude process was restarted while Pi ran your last tool calls. They completed; their results follow, in order. Continue from them."
    : "The Claude process was restarted. These messages happened in Pi after your last reply, in order. Continue from them.";
  const parts: Part[] = [`${lead}\n\n`, ...joinMessages(earlier), latest.length ? "" : "\n\nResume the task from where it stopped."];
  return [...partsToBlocks(parts), ...latest.flatMap(userBlocks)];
}
