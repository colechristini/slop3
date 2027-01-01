import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";

import * as McpToolExposure from "../../McpToolExposure.ts";

export const ToolSearchInput = Schema.Struct({
  query: Schema.String.check(Schema.isMaxLength(500)),
});

const toolSearchDescription = (linkedEnvironments = true): string =>
  `Find T3 Code tools you do not have yet. If tool_call is available, pass it the returned tool's name and your arguments. Otherwise search loads the tools so you can call them by name. Search by name or purpose: threads (t3_thread_*), projects (t3_project_*), worktrees, preview_* browser, device_*, html_preview/html_render, schedule_task, pull requests and guides, attachments, request_secret${linkedEnvironments ? ", environment links" : ""}. Exact names work too.`;

export const toolSearchMcpTool = (options?: {
  readonly linkedEnvironments?: boolean;
}): McpSchema.Tool =>
  new McpSchema.Tool({
    name: McpToolExposure.TOOL_SEARCH,
    description: toolSearchDescription(options?.linkedEnvironments !== false),
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 500 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
    },
  });
