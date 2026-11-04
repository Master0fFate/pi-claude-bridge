import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { API_ID, MODELS, PROVIDER_ID } from "../../src/models.js";
import { closeSession, linkParentSession, streamClaudeBridge } from "../../src/provider.js";

function sessionHeaderId(sessionFile: string | undefined): string | undefined {
  if (!sessionFile) return undefined;
  try {
    const firstLine = readFileSync(sessionFile, "utf8").split("\n", 1)[0];
    if (!firstLine) return undefined;
    const header = JSON.parse(firstLine) as { type?: string; id?: string };
    return header.type === "session" && typeof header.id === "string" ? header.id : undefined;
  } catch {
    return undefined;
  }
}

export default function (pi: ExtensionAPI) {
  let previousSessionId: string | undefined;
  pi.registerProvider(PROVIDER_ID, {
    baseUrl: "claude-code://local",
    apiKey: "claude-subscription",
    api: API_ID,
    models: MODELS,
    streamSimple: streamClaudeBridge,
  });
  pi.on("session_start", (event, ctx) => {
    const currentId = ctx.sessionManager.getSessionId();
    const parentId =
      (event.reason === "fork" ? previousSessionId : undefined) ??
      sessionHeaderId(ctx.sessionManager.getHeader()?.parentSession ?? (event.reason === "fork" ? event.previousSessionFile : undefined));
    previousSessionId = undefined;
    if (parentId) linkParentSession(currentId, parentId);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    const parentId = sessionHeaderId(ctx.sessionManager.getHeader()?.parentSession);
    if (parentId) linkParentSession(ctx.sessionManager.getSessionId(), parentId);
  });
  pi.on("session_shutdown", (event, ctx) => {
    const currentId = ctx.sessionManager.getSessionId();
    previousSessionId = event.reason === "fork" ? currentId : undefined;
    closeSession(currentId);
  });
}
