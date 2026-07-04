import { nativeImage } from "electron";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import {
  ToolLoopAgent,
  createGateway,
  stepCountIs,
  tool,
  type LanguageModel,
  type ModelMessage,
  type ToolSet
} from "ai";
import type { CommandResult } from "bash-tool";
import { createHash } from "node:crypto";
import { promises as fs, type Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

import {
  DEFAULT_AI_CHAT_SYSTEM_PROMPTS,
  type AiChatContextSummary,
  type AiHostCommandToolRequest,
  type AiHostCommandToolResult,
  type AiChatMessage,
  type AiChatMessageDiagnostics,
  type AiChatSkillInvocation,
  type AiChatToolTraceEntry,
  type InlineActionReadScope
} from "../shared/aiChat";
import { normalizeAiSkillNameKey } from "../shared/aiChatSkills";
import {
  formatMarkdownValidationIssues,
  validateMarkdownDocument,
  type MarkdownValidationIssue
} from "../shared/markdownValidation";
import {
  applyIntegralExecutionResultToMarkdown,
  extractMarkdownImageTargets,
  findIntegralBlockById,
  serializeIntegralBlockContent,
  toIntegralCodeBlock
} from "../shared/integralBlockMarkdown";
import {
  createInitialIntegralBlock,
  normalizeIntegralParams,
  type IntegralBlockDocument,
  type IntegralBlockTypeDefinition
} from "../shared/integral";
import type { IntegralWorkspaceService } from "./integralWorkspaceService";
import { getIntegralNotesGlobalSkillRootPaths } from "./pathTokens";
import {
  importPackageScriptsForPythonBlock,
  listExportedPackageSkillRootPaths
} from "./packageService";
import { WorkspaceVisualRenderService } from "./workspaceVisualRenderService";
import { WorkspaceService } from "./workspaceService";

type AiAgentSystemPrompt = string | null | undefined;

function normalizeSystemPrompt(value: AiAgentSystemPrompt, fallback: string): string {
  if (typeof value !== "string") {
    return fallback;
  }

  const normalized = value.replace(/\r\n?/g, "\n").trim();
  return normalized.length > 0 ? normalized : fallback;
}

const AGENT_SKILLS_DESTINATION = ".integral-ai-skills";
const MAX_WORKSPACE_FILE_COUNT = 5_000;
const MAX_WORKSPACE_FILE_SIZE_BYTES = 1_000_000;
const MAX_WORKSPACE_IMAGE_SIZE_BYTES = 8_000_000;
const IMAGE_FILE_EXTENSIONS = new Set([
  ".avif",
  ".bmp",
  ".gif",
  ".heic",
  ".heif",
  ".jpeg",
  ".jpg",
  ".png",
  ".svg",
  ".webp"
]);
const SKIPPED_WORKSPACE_DIRECTORIES = new Set([
  ".git",
  ".inline-action",
  ".integral-ai-skills",
  "dist",
  "dist-electron",
  "node_modules",
  "out"
]);
const TOOL_LOOP_MAX_STEPS = 50;
const CLAUDE_AGENT_SDK_MAX_TURNS_PER_STEP = 100;
const EXTERNAL_SDK_PROMPT_CHAR_BUDGET = 850_000;
const EXTERNAL_SDK_TRANSCRIPT_CHAR_BUDGET = 220_000;
const EXTERNAL_SDK_TRANSCRIPT_ENTRY_CHAR_BUDGET = 36_000;
const EXTERNAL_SDK_TOOL_RESULTS_CHAR_BUDGET = 80_000;
const EXTERNAL_SDK_TOOL_STRING_CHAR_BUDGET = 8_000;
const EXTERNAL_SDK_TOOL_ARRAY_ITEM_BUDGET = 20;
const EXTERNAL_SDK_TOOL_OBJECT_KEY_BUDGET = 60;
const WORKSPACE_MOUNT_PATH = "/workspace";
const MODEL_IMAGE_THUMBNAIL_MAX_EDGE = 512;
const MODEL_IMAGE_THUMBNAIL_MAX_BYTES = 120_000;
const MODEL_IMAGE_THUMBNAIL_MIN_EDGE = 160;
const MODEL_IMAGE_THUMBNAIL_QUALITIES = [72, 60, 48, 36] as const;
const IMAGE_CROP_INPUT_SCHEMA = z
  .object({
    height: z
      .number()
      .int()
      .min(1)
      .describe("Crop rectangle height in source image pixels."),
    width: z
      .number()
      .int()
      .min(1)
      .describe("Crop rectangle width in source image pixels."),
    x: z
      .number()
      .int()
      .min(0)
      .describe("Crop rectangle left coordinate in source image pixels."),
    y: z
      .number()
      .int()
      .min(0)
      .describe("Crop rectangle top coordinate in source image pixels.")
  })
  .describe("Optional source-pixel crop rectangle to inspect details from the image.");
const AGENTS_INSTRUCTION_FILE_PROMPT = [
  "# AGENTS.md Instructions",
  "If an AGENTS.md file exists in the workspace root, read it before answering or acting on workspace files, then follow its instructions.",
  "Before creating, editing, or deleting a workspace file, check for AGENTS.md files in the target file's directory and every ancestor directory up to the workspace root. Read every applicable AGENTS.md before making the change.",
  "When multiple AGENTS.md files apply, treat the deeper file as more specific for files under that directory."
].join("\n");

interface AiHostCommandExecutor {
  execute(
    request: AiHostCommandToolRequest,
    options?: {
      shellExecutablePath?: string | null;
    }
  ): Promise<AiHostCommandToolResult>;
}

interface AiAgentHostCommandOptions {
  shellExecutablePath?: string | null;
}

export interface AiAgentWorkspaceToolPolicy {
  canEditWorkspaceFiles?: boolean;
  canRunShellCommand?: boolean;
  readDirs?: string[];
  readScope?: InlineActionReadScope;
}

export interface AiAgentWorkspaceMutationEvent {
  relativePath: string;
  source: "writeWorkspaceFile";
}

interface AiAgentReadAccess {
  canRead: (relativePath: string) => boolean;
  description: string;
}

interface MarkdownWriteValidationFailure {
  issues: MarkdownValidationIssue[];
  message: string;
}

interface AiProviderBuiltInToolInfo {
  instructions: string[];
  tools: ToolSet;
}

export interface AiAgentStreamCallbacks {
  onTextDelta?: (textDelta: string) => void;
  onTextReset?: () => void;
  onToolTrace?: (toolTrace: AiChatToolTraceEntry[]) => void;
}

export type AiAgentExecutionRuntime =
  | {
      gatewayApiKey: string;
      mode: "gateway";
      modelId: string;
      providerOptions?: Record<string, unknown>;
    }
  | {
      apiKey: string;
      mode: "anthropic-direct";
      modelId: string;
    }
  | {
      apiKey: string;
      mode: "openai-direct";
      modelId: string;
    }
  | {
      apiKey?: string | null;
      mode: "claude-agent-sdk";
      modelId: string;
      sdkModelId: string | null;
      secretSource?: string;
      workspaceRootPath: string | null;
    }
  | {
      apiKey?: string | null;
      mode: "codex-sdk";
      modelId: string;
      sdkModelId: string | null;
      secretSource?: string;
      workspaceRootPath: string | null;
    };

type AiLanguageModelRuntime = Extract<
  AiAgentExecutionRuntime,
  { mode: "anthropic-direct" | "gateway" | "openai-direct" }
>;

type ExternalSdkRuntime = Extract<
  AiAgentExecutionRuntime,
  { mode: "claude-agent-sdk" | "codex-sdk" }
>;

interface ExternalSdkToolCall {
  input: unknown;
  name: string;
}

interface ExternalSdkToolResult {
  input: unknown;
  output: unknown;
  status: "error" | "success";
  toolName: string;
}

interface ExternalSdkTranscriptEntry {
  role: "assistant" | "tool" | "user";
  text: string;
  toolCalls?: ExternalSdkToolCall[];
  toolResults?: ExternalSdkToolResult[];
}

interface ExternalSdkTurnResponse {
  text: string;
  toolCalls: ExternalSdkToolCall[];
}

interface ExternalSdkToolSpec {
  description: string;
  inputSchema: Record<string, unknown>;
  name: string;
}

export class AiAgentService {
  constructor(
    private readonly workspaceService: WorkspaceService,
    private readonly workspaceVisualRenderService: WorkspaceVisualRenderService,
    private readonly getIntegralWorkspaceService?: () => IntegralWorkspaceService | null,
    private readonly hostCommandExecutor?: AiHostCommandExecutor,
    private readonly onWorkspaceMutation?: (event: AiAgentWorkspaceMutationEvent) => Promise<void>
  ) {}

  async submit({
    context,
    history,
    runtime,
    hostCommand,
    systemPrompt,
    stream
  }: {
    context: AiChatContextSummary;
    hostCommand?: AiAgentHostCommandOptions;
    history: AiChatMessage[];
    runtime: AiAgentExecutionRuntime;
    stream?: AiAgentStreamCallbacks;
    systemPrompt?: string | null;
  }): Promise<{
    diagnostics: AiChatMessageDiagnostics;
    text: string;
    updatedWorkspaceRelativePaths: string[];
  }> {
    const toolContext = await this.createToolContext(context, hostCommand);
    const messages = history.map(toModelMessage).filter(isDefined);

    if (isExternalSdkRuntime(runtime)) {
      return this.runExternalSdkAgent({
        instructions: buildAgentInstructions(context, toolContext, systemPrompt),
        maxSteps: TOOL_LOOP_MAX_STEPS,
        messages,
        runtime,
        stream,
        tools: toolContext.tools
      });
    }

    const { model, providerBuiltInTools, providerOptions } = this.createLanguageModel(runtime);
    const tools = {
      ...toolContext.tools,
      ...(providerBuiltInTools?.tools ?? {})
    };
    const agent = new ToolLoopAgent({
      instructions: buildAgentInstructions(
        context,
        toolContext,
        systemPrompt,
        providerBuiltInTools
      ),
      model,
      providerOptions: providerOptions as any,
      stopWhen: stepCountIs(TOOL_LOOP_MAX_STEPS),
      tools
    });

    if (stream) {
      return this.runStreamingAgent({
        agent,
        messages,
        runtime,
        stream
      });
    }

    const result = await agent.generate({
      messages
    });
    const toolTrace = buildToolTrace(result.steps);
    const text = result.text.trim();
    const responseText =
      text.length > 0
        ? text
        : buildFallbackAssistantText(toolTrace, result.finishReason ?? null);

    if (responseText.length === 0) {
      throw new Error("AI agent returned no assistant text.");
    }

    return {
      diagnostics: {
        finishReason: result.finishReason ?? null,
        modelId: result.steps.at(-1)?.model.modelId ?? runtime.modelId,
        stepCount: result.steps.length,
        toolTrace
      },
      text: responseText,
      updatedWorkspaceRelativePaths: collectUpdatedWorkspaceRelativePaths(result.steps)
    };
  }

  async generateForTask({
    context,
    extraTools,
    instructions,
    maxSteps = TOOL_LOOP_MAX_STEPS,
    prompt,
    runtime,
    hostCommand,
    stream,
    terminalToolNames,
    useWorkspaceTools,
    workspaceToolPolicy
  }: {
    context: AiChatContextSummary;
    extraTools?: ToolSet;
    hostCommand?: AiAgentHostCommandOptions;
    instructions: string;
    maxSteps?: number;
    prompt: string;
    runtime: AiAgentExecutionRuntime;
    stream?: AiAgentStreamCallbacks;
    terminalToolNames?: readonly string[];
    useWorkspaceTools: boolean;
    workspaceToolPolicy?: AiAgentWorkspaceToolPolicy;
  }): Promise<{
    diagnostics: AiChatMessageDiagnostics;
    text: string;
    updatedWorkspaceRelativePaths: string[];
  }> {
    const toolContext = useWorkspaceTools
      ? await this.createToolContext(context, hostCommand, workspaceToolPolicy)
      : {
          readScopeDescription: "workspace tools disabled",
          skillCount: 0,
          tools: {},
          workspaceMounted: false
        };
    const baseTools = {
      ...toolContext.tools,
      ...(extraTools ?? {})
    };
    const messages: ModelMessage[] = [
      {
        content: prompt,
        role: "user"
      }
    ];

    if (isExternalSdkRuntime(runtime)) {
      return this.runExternalSdkAgent({
        instructions: buildTaskInstructions(instructions, context, toolContext),
        maxSteps,
        messages,
        runtime,
        stream,
        terminalToolNames,
        tools: baseTools
      });
    }

    const { model, providerBuiltInTools, providerOptions } = this.createLanguageModel(runtime);
    const tools = {
      ...toolContext.tools,
      ...(providerBuiltInTools?.tools ?? {}),
      ...(extraTools ?? {})
    };
    const stopWhen =
      terminalToolNames && terminalToolNames.length > 0
        ? [
            stepCountIs(maxSteps),
            ...terminalToolNames.map((toolName) => hasSuccessfulToolCall(toolName))
          ]
        : stepCountIs(maxSteps);
    const agent = new ToolLoopAgent({
      instructions: buildTaskInstructions(
        instructions,
        context,
        toolContext,
        providerBuiltInTools
      ),
      model,
      providerOptions: providerOptions as any,
      stopWhen,
      tools
    });

    if (stream) {
      return this.runStreamingAgent({
        agent,
        messages,
        runtime,
        stream
      });
    }

    const result = await agent.generate({
      messages
    });
    const toolTrace = buildToolTrace(result.steps);
    const text = result.text.trim();
    const responseText =
      text.length > 0
        ? text
        : buildFallbackAssistantText(toolTrace, result.finishReason ?? null);

    if (responseText.length === 0) {
      throw new Error("AI agent returned no assistant text.");
    }

    return {
      diagnostics: {
        finishReason: result.finishReason ?? null,
        modelId: result.steps.at(-1)?.model.modelId ?? runtime.modelId,
        stepCount: result.steps.length,
        toolTrace
      },
      text: responseText,
      updatedWorkspaceRelativePaths: collectUpdatedWorkspaceRelativePaths(result.steps)
    };
  }

  private async runStreamingAgent({
    agent,
    messages,
    runtime,
    stream
  }: {
    agent: ToolLoopAgent<never, any, any>;
    messages: ModelMessage[];
    runtime: AiAgentExecutionRuntime;
    stream: AiAgentStreamCallbacks;
  }): Promise<{
    diagnostics: AiChatMessageDiagnostics;
    text: string;
    updatedWorkspaceRelativePaths: string[];
  }> {
    const result = await agent.stream({
      messages,
      onStepFinish: (stepResult) => {
        const toolTrace = buildToolTrace([stepResult as any]);

        if (toolTrace.length > 0) {
          stream.onToolTrace?.(toolTrace);
        }
      }
    });
    let responseText = "";
    let hasSeenStep = false;

    for await (const part of result.fullStream) {
      if (part.type === "start-step") {
        if (hasSeenStep) {
          stream.onTextReset?.();
        }

        hasSeenStep = true;
        responseText = "";
        continue;
      }

      if (part.type === "text-delta") {
        responseText += part.text;
        stream.onTextDelta?.(part.text);
        continue;
      }

      if (part.type === "error") {
        throw new Error(toStreamErrorMessage(part.error));
      }
    }

    const [steps, finishReason] = await Promise.all([result.steps, result.finishReason]);
    const toolTrace = buildToolTrace(steps as any);
    const text = responseText.trim();
    const finalResponseText =
      text.length > 0 ? text : buildFallbackAssistantText(toolTrace, finishReason ?? null);

    if (finalResponseText.length === 0) {
      throw new Error("AI agent returned no assistant text.");
    }

    return {
      diagnostics: {
        finishReason: finishReason ?? null,
        modelId: steps.at(-1)?.model.modelId ?? runtime.modelId,
        stepCount: steps.length,
        toolTrace
      },
      text: finalResponseText,
      updatedWorkspaceRelativePaths: collectUpdatedWorkspaceRelativePaths(steps as any)
    };
  }

  private async runExternalSdkAgent({
    instructions,
    maxSteps,
    messages,
    runtime,
    stream,
    terminalToolNames,
    tools
  }: {
    instructions: string;
    maxSteps: number;
    messages: ModelMessage[];
    runtime: ExternalSdkRuntime;
    stream?: AiAgentStreamCallbacks;
    terminalToolNames?: readonly string[];
    tools: ToolSet;
  }): Promise<{
    diagnostics: AiChatMessageDiagnostics;
    text: string;
    updatedWorkspaceRelativePaths: string[];
  }> {
    const toolSpecs = buildExternalSdkToolSpecs(tools);
    const responseSchema = buildExternalSdkTurnResponseSchema(toolSpecs);
    const transcript = modelMessagesToExternalTranscript(messages);
    const allToolTrace: AiChatToolTraceEntry[] = [];
    const allToolResults: ExternalSdkToolResult[] = [];
    let finishReason: string | null = "stop";
    let lastResponseText = "";
    let executedSteps = 0;

    for (let stepNumber = 1; stepNumber <= maxSteps; stepNumber += 1) {
      executedSteps = stepNumber;

      if (stepNumber > 1) {
        stream?.onTextReset?.();
      }

      const turnResponse = await runExternalSdkTurn({
        instructions,
        responseSchema,
        runtime,
        toolSpecs,
        transcript
      });
      const responseText = turnResponse.text.trim();
      lastResponseText = responseText;

      if (responseText.length > 0) {
        stream?.onTextDelta?.(responseText);
      }

      const toolCalls = turnResponse.toolCalls;

      if (toolCalls.length === 0) {
        finishReason = "stop";
        break;
      }

      const toolResults = await executeExternalSdkToolCalls({
        stepNumber,
        toolCalls,
        tools
      });
      allToolResults.push(...toolResults);
      const toolTrace = toolResults.map((result) => ({
        inputSummary: summarizeToolInput(result.toolName, result.input),
        outputSummary: summarizeToolOutput(result.toolName, result.output),
        status: result.status,
        stepNumber,
        toolName: result.toolName
      }));

      if (toolTrace.length > 0) {
        stream?.onToolTrace?.(toolTrace);
        allToolTrace.push(...toolTrace);
      }

      transcript.push({
        role: "assistant",
        text: responseText,
        toolCalls
      });
      transcript.push({
        role: "tool",
        text: formatExternalSdkToolResultsForTranscript(toolResults),
        toolResults
      });

      if (
        terminalToolNames?.some((toolName) =>
          toolResults.some((result) => result.toolName === toolName && result.status === "success")
        )
      ) {
        finishReason = "terminal-tool";
        break;
      }

      finishReason = "tool-calls";
    }

    if (finishReason === "tool-calls" && executedSteps >= maxSteps) {
      finishReason = "tool-call-loop-max-steps";
    }

    const responseText =
      lastResponseText.length > 0 ? lastResponseText : buildFallbackAssistantText(allToolTrace, finishReason);

    if (responseText.length === 0) {
      throw new Error("External AI SDK returned no assistant text.");
    }

    return {
      diagnostics: {
        finishReason,
        modelId: runtime.sdkModelId ?? runtime.modelId,
        stepCount: executedSteps,
        toolTrace: allToolTrace
      },
      text: responseText,
      updatedWorkspaceRelativePaths: collectUpdatedWorkspaceRelativePaths([
        { toolResults: allToolResults }
      ])
    };
  }

  private createLanguageModel(
    runtime: AiLanguageModelRuntime
  ): {
    model: LanguageModel;
    providerBuiltInTools?: AiProviderBuiltInToolInfo;
    providerOptions?: Record<string, unknown>;
  } {
    switch (runtime.mode) {
      case "gateway": {
        const gateway = createGateway({
          apiKey: runtime.gatewayApiKey
        });

        return {
          model: gateway(runtime.modelId),
          providerOptions: runtime.providerOptions
        };
      }

      case "anthropic-direct": {
        const anthropic = createAnthropic({
          apiKey: runtime.apiKey
        });

        return {
          model: anthropic(runtime.modelId as any),
          providerBuiltInTools: buildAnthropicBuiltInTools(anthropic)
        };
      }

      case "openai-direct": {
        const openai = createOpenAI({
          apiKey: runtime.apiKey
        });

        return {
          model: openai(runtime.modelId as any),
          providerBuiltInTools: buildOpenAiBuiltInTools(openai)
        };
      }
    }
  }

  private async createToolContext(
    context: AiChatContextSummary,
    hostCommand?: AiAgentHostCommandOptions,
    workspaceToolPolicy?: AiAgentWorkspaceToolPolicy
  ): Promise<{
    readScopeDescription: string;
    skillCount: number;
    tools: ToolSet;
    workspaceMounted: boolean;
  }> {
    const workspaceRootPath = this.workspaceService.currentRootPath;

    if (!workspaceRootPath) {
      return {
        readScopeDescription: "workspace not open",
        skillCount: 0,
        tools: {},
        workspaceMounted: false
      };
    }

    const effectivePolicy = normalizeWorkspaceToolPolicy(workspaceToolPolicy);
    const readAccess = createReadAccess(context, effectivePolicy);
    const { experimental_createSkillTool, createBashTool } =
      await importEsmModule<typeof import("bash-tool")>("bash-tool");
    const mergedSkillsDirectoryPath = await prepareAgentSkillsDirectory(workspaceRootPath);
    const [workspaceFiles, skillToolkit] = await Promise.all([
      collectWorkspaceFiles(workspaceRootPath, readAccess),
      mergedSkillsDirectoryPath
        ? experimental_createSkillTool({
            destination: AGENT_SKILLS_DESTINATION,
            skillsDirectory: mergedSkillsDirectoryPath
          })
        : Promise.resolve(null)
    ]);
    const bashToolkit = await createBashTool({
      destination: WORKSPACE_MOUNT_PATH,
      extraInstructions: buildBashToolInstructions(skillToolkit?.instructions),
      files: {
        ...workspaceFiles,
        ...(skillToolkit?.files ?? {})
      },
      maxFiles: 0,
      onAfterBashCall: ({ command, result }) => {
        const hintedResult = addHostCommandHintForUnsupportedBashFailure(command, result);

        return hintedResult ? { result: hintedResult } : undefined;
      }
    });
    const persistentWorkspaceTools = createPersistentWorkspaceTools(
      workspaceRootPath,
      this.workspaceService,
      this.workspaceVisualRenderService,
      this.getIntegralWorkspaceService,
      this.hostCommandExecutor,
      hostCommand,
      effectivePolicy,
      readAccess,
      this.onWorkspaceMutation
    );

    return {
      readScopeDescription: readAccess.description,
      skillCount: skillToolkit?.skills.length ?? 0,
      tools: skillToolkit
        ? {
            ...persistentWorkspaceTools,
            skill: skillToolkit.skill,
            ...bashToolkit.tools
          }
        : { ...persistentWorkspaceTools, ...bashToolkit.tools },
      workspaceMounted: true
    };
  }
}

function isExternalSdkRuntime(runtime: AiAgentExecutionRuntime): runtime is ExternalSdkRuntime {
  return runtime.mode === "claude-agent-sdk" || runtime.mode === "codex-sdk";
}

function buildExternalSdkToolSpecs(tools: ToolSet): ExternalSdkToolSpec[] {
  return Object.entries(tools)
    .map(([name, toolDefinition]) => {
      const description =
        typeof (toolDefinition as any).description === "string"
          ? (toolDefinition as any).description
          : "";
      const inputSchema = toExternalSdkJsonSchema((toolDefinition as any).inputSchema);

      return {
        description,
        inputSchema,
        name
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

function toExternalSdkJsonSchema(inputSchema: unknown): Record<string, unknown> {
  if (isRecord(inputSchema) && typeof inputSchema.toJSONSchema === "function") {
    return normalizeJsonSchemaRecord(inputSchema.toJSONSchema());
  }

  try {
    return normalizeJsonSchemaRecord(z.toJSONSchema(inputSchema as any));
  } catch {
    return {
      additionalProperties: true,
      type: "object"
    };
  }
}

function normalizeJsonSchemaRecord(value: unknown): Record<string, unknown> {
  return isRecord(value)
    ? value
    : {
        additionalProperties: true,
        type: "object"
      };
}

function buildExternalSdkTurnResponseSchema(
  toolSpecs: readonly ExternalSdkToolSpec[]
): Record<string, unknown> {
  const toolNames =
    toolSpecs.length > 0 ? toolSpecs.map((spec) => spec.name) : ["__no_tool__"];

  return {
    additionalProperties: false,
    properties: {
      text: {
        type: "string"
      },
      tool_calls: {
        items: {
          additionalProperties: false,
          properties: {
            input_json: {
              description:
                "JSON object string for the tool input. Use {} when the tool takes no input.",
              type: "string"
            },
            name: {
              enum: toolNames,
              type: "string"
            }
          },
          required: ["name", "input_json"],
          type: "object"
        },
        type: "array"
      }
    },
    required: ["text", "tool_calls"],
    type: "object"
  };
}

async function runExternalSdkTurn({
  instructions,
  responseSchema,
  runtime,
  toolSpecs,
  transcript
}: {
  instructions: string;
  responseSchema: Record<string, unknown>;
  runtime: ExternalSdkRuntime;
  toolSpecs: readonly ExternalSdkToolSpec[];
  transcript: readonly ExternalSdkTranscriptEntry[];
}): Promise<ExternalSdkTurnResponse> {
  const prompt = buildExternalSdkPrompt({
    instructions,
    runtime,
    toolSpecs,
    transcript
  });
  const rawResponse =
    runtime.mode === "claude-agent-sdk"
      ? await runClaudeAgentSdkTurn(runtime, prompt, responseSchema)
      : await runCodexSdkTurn(runtime, prompt, responseSchema);

  return normalizeExternalSdkTurnResponse(rawResponse);
}

async function runClaudeAgentSdkTurn(
  runtime: Extract<ExternalSdkRuntime, { mode: "claude-agent-sdk" }>,
  prompt: string,
  responseSchema: Record<string, unknown>
): Promise<unknown> {
  const { query } = await importEsmModule<typeof import("@anthropic-ai/claude-agent-sdk")>(
    "@anthropic-ai/claude-agent-sdk"
  );
  const sdkWorkingDirectory = await prepareExternalSdkWorkingDirectory(runtime.workspaceRootPath);
  const resultStream = query({
    prompt,
    options: {
      allowedTools: [],
      cwd: sdkWorkingDirectory,
      disallowedTools: ["Bash", "Edit", "MultiEdit", "NotebookEdit", "Write"],
      env: buildExternalSdkLocalAuthEnv({
        CLAUDE_AGENT_SDK_CLIENT_APP: "integralnotes-ai-chat/0.1.0"
      }),
      maxTurns: CLAUDE_AGENT_SDK_MAX_TURNS_PER_STEP,
      model: runtime.sdkModelId ?? undefined,
      outputFormat: {
        schema: responseSchema,
        type: "json_schema"
      },
      permissionMode: "dontAsk",
      persistSession: false,
      tools: []
    }
  });
  let finalResult: unknown = null;
  const errors: string[] = [];

  try {
    for await (const message of resultStream) {
      if (!isRecord(message) || message.type !== "result") {
        continue;
      }

      if (message.subtype === "success") {
        finalResult = message.structured_output ?? message.result ?? null;
        continue;
      }

      if (Array.isArray(message.errors)) {
        errors.push(...message.errors.filter((item): item is string => typeof item === "string"));
      }
    }
  } catch (error) {
    const message = toStreamErrorMessage(error);

    if (/maximum number of turns|error_max_turns/iu.test(message)) {
      throw new Error(
        `Claude Agent SDK reached its per-step turn limit (${CLAUDE_AGENT_SDK_MAX_TURNS_PER_STEP}) before returning structured output. ${message}`
      );
    }

    throw error;
  }

  if (finalResult === null) {
    throw new Error(
      errors.length > 0
        ? `Claude Agent SDK request failed: ${errors.join("; ")}`
        : "Claude Agent SDK returned no result."
    );
  }

  return finalResult;
}

async function runCodexSdkTurn(
  runtime: Extract<ExternalSdkRuntime, { mode: "codex-sdk" }>,
  prompt: string,
  responseSchema: Record<string, unknown>
): Promise<unknown> {
  const { Codex } = await importEsmModule<typeof import("@openai/codex-sdk")>(
    "@openai/codex-sdk"
  );
  const codex = new Codex({
    env: buildExternalSdkLocalAuthEnv()
  });
  const sdkWorkingDirectory = await prepareExternalSdkWorkingDirectory(runtime.workspaceRootPath);
  const thread = codex.startThread({
    approvalPolicy: "never",
    model: runtime.sdkModelId ?? undefined,
    networkAccessEnabled: false,
    sandboxMode: "read-only",
    skipGitRepoCheck: true,
    workingDirectory: sdkWorkingDirectory
  });
  const turn = await thread.run(prompt, {
    outputSchema: responseSchema
  });

  return turn.finalResponse;
}

async function prepareExternalSdkWorkingDirectory(
  workspaceRootPath: string | null
): Promise<string> {
  const workspaceKey = workspaceRootPath
    ? createHash("sha1").update(path.resolve(workspaceRootPath)).digest("hex").slice(0, 12)
    : "no-workspace";
  const directoryPath = path.join(
    os.tmpdir(),
    "integralnotes-ai-chat-sdk-cwd",
    workspaceKey
  );

  await fs.mkdir(directoryPath, { recursive: true });
  return directoryPath;
}

const EXTERNAL_SDK_BLOCKED_API_ENV_KEYS = new Set([
  "AI_GATEWAY_API_KEY",
  "ANTHROPIC_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_API_KEY",
  "VERCEL_OIDC_TOKEN"
]);

function buildExternalSdkLocalAuthEnv(
  overrides: Record<string, string | undefined> = {}
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (EXTERNAL_SDK_BLOCKED_API_ENV_KEYS.has(key.toUpperCase())) {
      continue;
    }

    if (typeof value === "string") {
      env[key] = value;
    }
  }

  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === "string" && value.length > 0) {
      env[key] = value;
    }
  }

  return env;
}

function normalizeExternalSdkTurnResponse(value: unknown): ExternalSdkTurnResponse {
  const parsedValue = typeof value === "string" ? parseExternalSdkJsonResponse(value) : value;

  if (!isRecord(parsedValue)) {
    throw new Error("External AI SDK returned a response that was not a JSON object.");
  }

  const text = typeof parsedValue.text === "string" ? parsedValue.text : "";
  const rawToolCalls = Array.isArray(parsedValue.tool_calls) ? parsedValue.tool_calls : [];

  return {
    text,
    toolCalls: rawToolCalls
      .map((item): ExternalSdkToolCall | null => {
        if (!isRecord(item) || typeof item.name !== "string") {
          return null;
        }

        const name = item.name.trim();

        if (name.length === 0 || name === "__no_tool__") {
          return null;
        }

        return {
          input: parseExternalSdkToolInputJson(item),
          name
        };
      })
      .filter(isDefined)
  };
}

function parseExternalSdkToolInputJson(item: Record<string, any>): unknown {
  if (typeof item.input_json === "string") {
    const trimmed = item.input_json.trim();

    if (trimmed.length === 0) {
      return {};
    }

    try {
      const parsed = JSON.parse(trimmed);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  return item.input ?? {};
}

function parseExternalSdkJsonResponse(text: string): unknown {
  const trimmed = text.trim();
  const fencedMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  const jsonText = fencedMatch ? fencedMatch[1].trim() : trimmed;

  try {
    return JSON.parse(jsonText);
  } catch (error) {
    throw new Error(`External AI SDK returned invalid JSON: ${toStreamErrorMessage(error)}`);
  }
}

function buildExternalSdkPrompt({
  instructions,
  runtime,
  toolSpecs,
  transcript
}: {
  instructions: string;
  runtime: ExternalSdkRuntime;
  toolSpecs: readonly ExternalSdkToolSpec[];
  transcript: readonly ExternalSdkTranscriptEntry[];
}): string {
  const providerLabel =
    runtime.mode === "claude-agent-sdk" ? "Claude Agent SDK" : "Codex SDK";
  const toolSpecsText = JSON.stringify(compactExternalSdkToolSpecs(toolSpecs), null, 2);
  const buildPrompt = (transcriptBudget: number): string => [
    "# IntegralNotes AI Chat Instructions",
    instructions.trim(),
    "",
    "# SDK Boundary",
    `You are running through ${providerLabel}. Use this SDK only as the reasoning and planning engine for IntegralNotes.`,
    "Do not rely on SDK built-in file read, file edit, shell, or command tools.",
    "The SDK process working directory is intentionally isolated from the real workspace.",
    "If you need workspace inspection, file persistence, rendering, command execution, or insertion, request one of the IntegralNotes tools listed below through tool_calls.",
    "All real workspace reads, file writes, and host commands must go through IntegralNotes tools so the app can validate, persist, and ask for approval.",
    "When a tool result contains `agentFeedback`, treat it as a correction instruction for your next tool call. Prefer retrying with corrected tool input when the task is still achievable; do not switch to a manual fallback only because one tool call returned a correctable error.",
    "",
    "# Available IntegralNotes Tools",
    toolSpecsText,
    "",
    "# Conversation Transcript",
    formatExternalSdkTranscript(transcript, transcriptBudget),
    "",
    "# Response Contract",
    "Return exactly one JSON object matching the provided schema.",
    "`text` is the assistant text visible to the user for this turn.",
    "`tool_calls` is an array of IntegralNotes tool calls to execute before the final answer. Use [] when no tool is needed.",
    "Each tool call must use an exact tool `name` from Available IntegralNotes Tools.",
    "Each tool call must set `input_json` to a JSON object string matching that tool schema, for example \"{\\\"path\\\":\\\"README.md\\\"}\".",
    "Do not wrap the JSON in Markdown fences."
  ].join("\n");

  let prompt = buildPrompt(EXTERNAL_SDK_TRANSCRIPT_CHAR_BUDGET);

  if (prompt.length <= EXTERNAL_SDK_PROMPT_CHAR_BUDGET) {
    return prompt;
  }

  const overflow = prompt.length - EXTERNAL_SDK_PROMPT_CHAR_BUDGET;
  const nextBudget = Math.max(24_000, EXTERNAL_SDK_TRANSCRIPT_CHAR_BUDGET - overflow - 8_000);
  prompt = buildPrompt(nextBudget);

  if (prompt.length <= EXTERNAL_SDK_PROMPT_CHAR_BUDGET) {
    return prompt;
  }

  return truncateExternalSdkText(prompt, EXTERNAL_SDK_PROMPT_CHAR_BUDGET);
}

function modelMessagesToExternalTranscript(messages: readonly ModelMessage[]): ExternalSdkTranscriptEntry[] {
  return messages.map((message) => ({
    role: message.role === "assistant" ? "assistant" : "user",
    text: modelMessageContentToText((message as any).content)
  }));
}

function modelMessageContentToText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }

  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .map((part) => {
      if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
        return part.text;
      }

      if (isRecord(part) && part.type === "image") {
        return "[image attachment omitted for external SDK runtime]";
      }

      return "";
    })
    .filter((part) => part.trim().length > 0)
    .join("\n");
}

function formatExternalSdkTranscript(
  transcript: readonly ExternalSdkTranscriptEntry[],
  maxChars: number = EXTERNAL_SDK_TRANSCRIPT_CHAR_BUDGET
): string {
  if (transcript.length === 0) {
    return "(empty)";
  }

  const entries: string[] = [];
  let remainingChars = Math.max(1_000, maxChars);
  let omittedCount = 0;

  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const formattedEntry = formatExternalSdkTranscriptEntry(transcript[index]!, index, remainingChars);
    const entryLength = formattedEntry.length + (entries.length > 0 ? 2 : 0);

    if (entryLength > remainingChars && entries.length > 0) {
      omittedCount = index + 1;
      break;
    }

    entries.unshift(formattedEntry);
    remainingChars -= Math.min(entryLength, remainingChars);

    if (remainingChars <= 0) {
      omittedCount = index;
      break;
    }
  }

  if (omittedCount > 0) {
    entries.unshift(
      [
        `## Earlier transcript omitted`,
        `${omittedCount} older message(s) were omitted to stay within the external SDK input limit.`,
        "Use workspace tools to re-read any omitted file evidence if needed."
      ].join("\n")
    );
  }

  return entries.join("\n\n");
}

function formatExternalSdkTranscriptEntry(
  entry: ExternalSdkTranscriptEntry,
  index: number,
  maxChars: number
): string {
  const lines = [`## ${index + 1}. ${entry.role}`];
  const text = entry.text.trim();

  if (text.length > 0) {
    lines.push(truncateExternalSdkText(text, EXTERNAL_SDK_TRANSCRIPT_ENTRY_CHAR_BUDGET));
  }

  if (entry.toolCalls && entry.toolCalls.length > 0) {
    lines.push("");
    lines.push("Requested tool calls:");
    lines.push(truncateExternalSdkText(JSON.stringify(entry.toolCalls, null, 2), 12_000));
  }

  if (entry.toolResults && entry.toolResults.length > 0) {
    lines.push("");
    lines.push("Tool results:");
    lines.push(formatExternalSdkToolResultsForTranscript(entry.toolResults));
  }

  return truncateExternalSdkText(lines.join("\n"), Math.max(1_000, maxChars));
}

async function executeExternalSdkToolCalls({
  stepNumber,
  toolCalls,
  tools
}: {
  stepNumber: number;
  toolCalls: readonly ExternalSdkToolCall[];
  tools: ToolSet;
}): Promise<ExternalSdkToolResult[]> {
  const results: ExternalSdkToolResult[] = [];

  for (const [index, toolCall] of toolCalls.entries()) {
    const toolDefinition = tools[toolCall.name] as
      | {
          execute?: (input: unknown, options?: unknown) => Promise<unknown> | unknown;
          inputSchema?: unknown;
        }
      | undefined;

    if (!toolDefinition?.execute) {
      results.push({
        input: toolCall.input,
        output: { error: `Unknown IntegralNotes tool: ${toolCall.name}` },
        status: "error",
        toolName: toolCall.name
      });
      continue;
    }

    try {
      const parsedInput = parseExternalSdkToolInput(
        toolCall.name,
        toolDefinition.inputSchema,
        toolCall.input
      );
      const output = await toolDefinition.execute(parsedInput, {
        toolCallId: `external-sdk-${stepNumber}-${index + 1}`,
        toolName: toolCall.name
      });

      results.push({
        input: parsedInput,
        output,
        status: determineToolTraceStatus(toolCall.name, output),
        toolName: toolCall.name
      });
    } catch (error) {
      results.push({
        input: toolCall.input,
        output: { error: toStreamErrorMessage(error) },
        status: "error",
        toolName: toolCall.name
      });
    }
  }

  return results;
}

function parseExternalSdkToolInput(
  toolName: string,
  inputSchema: unknown,
  input: unknown
): unknown {
  const normalizedInput = normalizeExternalSdkToolInput(toolName, input);

  if (isRecord(inputSchema) && typeof inputSchema.safeParse === "function") {
    const parsed = inputSchema.safeParse(normalizedInput);

    if (!parsed.success) {
      throw new Error(`Tool input validation failed: ${String(parsed.error)}`);
    }

    return parsed.data;
  }

  return normalizedInput;
}

function normalizeExternalSdkToolInput(toolName: string, input: unknown): unknown {
  if (toolName !== "skill" || !isRecord(input) || typeof input.skillName === "string") {
    return input;
  }

  const skillName = ["skill", "name", "id"]
    .map((key) => input[key])
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);

  return skillName ? { ...input, skillName } : input;
}

function formatExternalSdkToolResultsForTranscript(
  toolResults: readonly ExternalSdkToolResult[]
): string {
  const detailedResults = toolResults.map((result) => ({
    agentFeedback: buildExternalSdkToolAgentFeedback(result),
    input: compactExternalSdkToolValue(result.input),
    output: compactExternalSdkToolValue(result.output),
    status: result.status,
    toolName: result.toolName
  }));
  const detailedText = JSON.stringify(detailedResults, null, 2);

  if (detailedText.length <= EXTERNAL_SDK_TOOL_RESULTS_CHAR_BUDGET) {
    return detailedText;
  }

  return JSON.stringify(
    {
      note: "Tool results were compacted to fit the external SDK input limit. Use the listed agentFeedback and summaries to decide the next tool call. Re-read files with tools when full content is needed.",
      results: toolResults.map((result) => ({
        agentFeedback: buildExternalSdkToolAgentFeedback(result),
        inputSummary: summarizeToolInput(result.toolName, result.input),
        outputSummary: summarizeToolOutput(result.toolName, result.output),
        status: result.status,
        toolName: result.toolName
      }))
    },
    null,
    2
  );
}

function compactExternalSdkToolSpecs(
  toolSpecs: readonly ExternalSdkToolSpec[]
): ExternalSdkToolSpec[] {
  return toolSpecs.map((spec) => ({
    ...spec,
    description: truncateExternalSdkText(spec.description, 8_000),
    inputSchema: compactExternalSdkToolValue(spec.inputSchema, 0) as Record<string, unknown>
  }));
}

function compactExternalSdkToolValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return truncateExternalSdkText(value, EXTERNAL_SDK_TOOL_STRING_CHAR_BUDGET);
  }

  if (typeof value !== "object" || value === null) {
    return value;
  }

  if (Array.isArray(value)) {
    const items = value
      .slice(0, EXTERNAL_SDK_TOOL_ARRAY_ITEM_BUDGET)
      .map((item) => compactExternalSdkToolValue(item, depth + 1));

    if (value.length > EXTERNAL_SDK_TOOL_ARRAY_ITEM_BUDGET) {
      items.push({ omittedItems: value.length - EXTERNAL_SDK_TOOL_ARRAY_ITEM_BUDGET });
    }

    return items;
  }

  if (depth >= 6) {
    return "[nested object omitted]";
  }

  const compacted: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);

  for (const [index, [key, propertyValue]] of entries.entries()) {
    if (index >= EXTERNAL_SDK_TOOL_OBJECT_KEY_BUDGET) {
      compacted.omittedKeys = entries.length - EXTERNAL_SDK_TOOL_OBJECT_KEY_BUDGET;
      break;
    }

    if (isExternalSdkLargePayloadKey(key)) {
      compacted[key] = describeExternalSdkOmittedPayload(propertyValue);
      continue;
    }

    compacted[key] = compactExternalSdkToolValue(propertyValue, depth + 1);
  }

  return compacted;
}

function isExternalSdkLargePayloadKey(key: string): boolean {
  return /^(?:base64Data|dataUrl|image|imageData|content|data|stdout|stderr)$/iu.test(key);
}

function describeExternalSdkOmittedPayload(value: unknown): string {
  if (typeof value === "string") {
    return `[omitted ${value.length} chars; call a workspace read/render tool again if full content is needed]`;
  }

  if (Array.isArray(value)) {
    return `[omitted array with ${value.length} item(s)]`;
  }

  return "[omitted large payload]";
}

function truncateExternalSdkText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }

  const omission = `\n...[omitted ${value.length - maxChars} chars to fit external SDK input limit]...\n`;
  const headLength = Math.max(0, Math.floor((maxChars - omission.length) * 0.6));
  const tailLength = Math.max(0, maxChars - omission.length - headLength);

  return `${value.slice(0, headLength)}${omission}${value.slice(value.length - tailLength)}`;
}

function buildExternalSdkToolAgentFeedback(result: ExternalSdkToolResult): string | undefined {
  if (result.status !== "error") {
    return undefined;
  }

  const outputError = getToolOutputErrorMessage(result.output);
  const base = outputError ? `${result.toolName} failed: ${outputError}` : `${result.toolName} failed.`;

  if (/Tool input validation failed/iu.test(outputError)) {
    if (result.toolName === "skill") {
      return [
        base,
        "Retry the skill tool with input_json exactly like {\"skillName\":\"gradient-optimization\"}.",
        "Do not use skill/name/id as the top-level key for the skill tool."
      ].join(" ");
    }

    return [
      base,
      "Read the tool schema in Available IntegralNotes Tools, correct input_json, and retry before using a manual fallback."
    ].join(" ");
  }

  if (result.toolName === "resolveManagedDataById" && /Managed data was not found for ID:/iu.test(outputError)) {
    return [
      base,
      "Managed data IDs are metadata IDs stored in itg-notes in/out fields or returned by tools, normally FL-xxxxxxxx for files or DTS-xxxxxxxx for datasets.",
      "A visible folder, display name, or file path is not necessarily the managed data ID even if it looks like DTS-xxxxxxxx.",
      "If the value came from a path or report folder, retry with resolveManagedDataByPath using a workspace path such as <folder>/<folder>.idts, or inspect the file directly with readWorkspaceFile/renderWorkspaceDocument."
    ].join(" ");
  }

  if (result.toolName === "resolveManagedDataByPath" && /Managed data was not found for path:/iu.test(outputError)) {
    return [
      base,
      "Verify the workspace-relative path from the note, dataset metadata, or file tree, then retry with the current path.",
      "For generated dataset reports, useful paths often look like <dataset-folder>/<dataset-folder>.idts or <dataset-folder>/00_report.html."
    ].join(" ");
  }

  if (
    (result.toolName === "readWorkspaceFile" || result.toolName === "renderWorkspaceDocument") &&
    /(not found|ENOENT|no such file)/iu.test(outputError)
  ) {
    return [
      base,
      "The requested workspace path is missing or stale.",
      "Search/list the workspace or resolve the relevant managed data ID to get the current path, then retry with the current file path."
    ].join(" ");
  }

  if (result.toolName === "appendIntegralBlockToNote" || result.toolName === "writeWorkspaceFile") {
    const validationMessage = getStringProperty(result.output, "validationMessage");

    if (validationMessage) {
      return [
        `${result.toolName} validation failed: ${validationMessage}`,
        "Revise the Markdown/YAML according to the validation issue and retry the same persistence tool before falling back."
      ].join(" ");
    }
  }

  if (result.toolName === "runAnalysisBlock") {
    const errorMessage = getStringProperty(result.output, "errorMessage");
    const summary = getStringProperty(result.output, "summary");
    const logLines = isRecord(result.output) && Array.isArray(result.output.logLines)
      ? result.output.logLines.filter((line): line is string => typeof line === "string")
      : [];
    const detail = [errorMessage, summary, ...logLines.slice(0, 3)]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .join(" ");

    return [
      detail ? `runAnalysisBlock failed: ${detail}` : base,
      "Use the returned error/log details to decide whether to adjust the block, inspect generated logs, or run a new block. Do not rerun an executed block; create a new block when needed."
    ].join(" ");
  }

  return `${base} Use the error text to correct the next tool call when possible before using a manual fallback.`;
}

function getToolOutputErrorMessage(output: unknown): string {
  return getStringProperty(output, "error") ?? "";
}

function getStringProperty(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const property = value[key];
  return typeof property === "string" && property.trim().length > 0 ? property.trim() : undefined;
}

function buildAgentInstructions(
  context: AiChatContextSummary,
  toolContext: {
    readScopeDescription?: string;
    skillCount: number;
    workspaceMounted: boolean;
  },
  systemPrompt?: string | null,
  providerBuiltInTools?: AiProviderBuiltInToolInfo
): string {
  const lines = [
    normalizeSystemPrompt(systemPrompt, DEFAULT_AI_CHAT_SYSTEM_PROMPTS.chatPanel),
    "",
    AGENTS_INSTRUCTION_FILE_PROMPT,
    ""
  ];

  lines.push(buildWorkspaceContextInstructions(context, toolContext));
  lines.push(...buildProviderBuiltInToolInstructionLines(providerBuiltInTools));

  return lines.join("\n");
}

function buildTaskInstructions(
  instructions: string,
  context: AiChatContextSummary,
  toolContext: {
    readScopeDescription?: string;
    skillCount: number;
    workspaceMounted: boolean;
  },
  providerBuiltInTools?: AiProviderBuiltInToolInfo
): string {
  return [
    instructions.trim(),
    "",
    AGENTS_INSTRUCTION_FILE_PROMPT,
    "",
    buildWorkspaceContextInstructions(context, toolContext),
    ...buildProviderBuiltInToolInstructionLines(providerBuiltInTools)
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n");
}

function buildProviderBuiltInToolInstructionLines(
  providerBuiltInTools?: AiProviderBuiltInToolInfo
): string[] {
  if (!providerBuiltInTools || providerBuiltInTools.instructions.length === 0) {
    return [];
  }

  return ["", ...providerBuiltInTools.instructions];
}

function buildWorkspaceContextInstructions(
  context: AiChatContextSummary,
  toolContext: {
    readScopeDescription?: string;
    skillCount: number;
    workspaceMounted: boolean;
  }
): string {
  const lines = [
    `workspace: ${context.workspaceRootName ?? "(not open)"}`,
    `active path: ${context.activeRelativePath ?? "(none)"}`,
    `workspace tools mounted: ${toolContext.workspaceMounted ? "yes" : "no"}`,
    `workspace read scope: ${toolContext.readScopeDescription ?? "entire workspace"}`,
    `skills available: ${toolContext.skillCount}`
  ];

  if (context.activeDocumentName) {
    lines.push(`active document name: ${context.activeDocumentName}`);
  }

  if (context.activeDocumentKind) {
    lines.push(`active document kind: ${context.activeDocumentKind}`);
  }

  if (context.selectedPaths.length > 0) {
    lines.push(`selected paths: ${context.selectedPaths.join(", ")}`);
  }

  if (context.activeDocumentExcerpt) {
    lines.push("");
    lines.push("active document excerpt:");
    lines.push(context.activeDocumentExcerpt);
  }

  return lines.join("\n");
}

function buildBashToolInstructions(skillInstructions?: string): string {
  const lines = [
    `The local workspace is mounted at ${WORKSPACE_MOUNT_PATH}.`,
    "Use relative paths from the current working directory unless an absolute mounted path is clearer.",
    "The bash runtime supports rg, find, grep, ls, head, tail, sed, jq, cat, and related Unix-style commands.",
    "The bash runtime is a browser/sandbox environment. If bash says a command is unavailable or unsupported there, retry with runShellCommand instead of repeating bash.",
    "When the user asks about files beyond the active excerpt, start with rg/find/ls/readFile instead of answering from memory.",
    "Workspace files are preloaded into the sandbox for this request. Text files include real content; binary or oversized files may appear as placeholder stubs so they remain discoverable via find/ls.",
    `Use readWorkspaceImage when you need to inspect an image file in the real workspace by path. It sends a default thumbnail capped near ${MODEL_IMAGE_THUMBNAIL_MAX_EDGE}px; pass crop in source image pixels when you need details from a region.`,
    "Use readWorkspaceFile when you need to read a real workspace text file, especially a file generated earlier in the same tool loop.",
    `Use renderWorkspaceDocument when you need a visual rendering of a markdown/html/text workspace file, including embedded HTML charts. It sends a default screenshot thumbnail capped near ${MODEL_IMAGE_THUMBNAIL_MAX_EDGE}px; pass crop in rendered screenshot pixels when you need a region.`,
    "When markdown contains a linked or embedded .html/.htm path and visual content matters, call renderWorkspaceDocument on that HTML path rather than relying only on the markdown source.",
    "Any writes done through bash/writeFile are overlay-only preview changes. They do not persist to the real workspace yet.",
    "Use writeWorkspaceFile when you need to persist a real workspace text edit.",
    "Use appendIntegralBlockToNote when you need to add a new itg-notes block. It uses the same block catalog defaults as the UI and imports package Python blocks when needed.",
    "Use runAnalysisBlock when you need to execute an existing visible itg-notes block by source note path and block ID. This includes runtime-plugin blocks such as shimadzu-lc/run-sequence; do not claim those blocks are impossible for the agent to run. Because shimadzu-lc/run-sequence can operate real LC hardware through LabSolutions Sync, run it only when the user has explicitly asked you to execute that specific LC trial or has clearly approved it. If it returns htmlReportPaths, inspect relevant reports with renderWorkspaceDocument.",
    "Use runShellCommand only when you need a real host PowerShell command. It always asks the user for approval first, and the user may edit or reject the command.",
    "Do not tell the user that files were saved; instead describe preview changes or proposed edits."
  ];

  if (skillInstructions && skillInstructions.trim().length > 0) {
    lines.push("");
    lines.push(skillInstructions.trim());
  }

  return lines.join("\n");
}

const BASH_UNSUPPORTED_HOST_COMMAND_HINT =
  "hint: This bash sandbox cannot run some host executables. If this command requires the user's real machine, retry with runShellCommand so it runs through approved PowerShell.";

function addHostCommandHintForUnsupportedBashFailure(
  command: string,
  result: CommandResult
): CommandResult | null {
  if (result.exitCode === 0 || !isUnsupportedBashCommandFailure(command, result)) {
    return null;
  }

  if (bashResultAlreadyHasHostCommandHint(result)) {
    return null;
  }

  return {
    ...result,
    stderr: appendLine(result.stderr, BASH_UNSUPPORTED_HOST_COMMAND_HINT)
  };
}

function isUnsupportedBashCommandFailure(command: string, result: CommandResult): boolean {
  const output = `${result.stderr}\n${result.stdout}`.toLowerCase();
  const normalizedCommand = command.trim().toLowerCase();

  if (/(^|\n|\s)(?:bash:\s*)?[^:\n]+:\s*command not found\b/u.test(output)) {
    return true;
  }

  if (/not available in browser environments/u.test(output)) {
    return true;
  }

  if (/exclude\s+['"`]?[\w.-]+['"`]?\s+from your commands or use the node\.js bundle/u.test(output)) {
    return true;
  }

  if (/(browser|sandbox|just-bash).{0,80}(unsupported|not supported|unavailable|not available)/u.test(output)) {
    return true;
  }

  if (/(unsupported|not supported|unavailable|not available).{0,80}(browser|sandbox|just-bash)/u.test(output)) {
    return true;
  }

  return (
    /\b(?:python|python3|py|pip|pip3|node|npm|pnpm|yarn|npx)\b/u.test(normalizedCommand) &&
    /\b(?:command not found|not available|unsupported|not supported)\b/u.test(output)
  );
}

function bashResultAlreadyHasHostCommandHint(result: CommandResult): boolean {
  const output = `${result.stderr}\n${result.stdout}`.toLowerCase();

  return output.includes(BASH_UNSUPPORTED_HOST_COMMAND_HINT.toLowerCase());
}

function appendLine(text: string, line: string): string {
  const trimmedText = text.trimEnd();

  return trimmedText.length > 0 ? `${trimmedText}\n${line}` : line;
}

function buildOpenAiBuiltInTools(openai: ReturnType<typeof createOpenAI>): AiProviderBuiltInToolInfo {
  return {
    instructions: [
      "Provider built-in web_search is available through OpenAI. Use it only when the user asks for current public web information or when an answer materially depends on external facts that may have changed.",
      "Do not use web_search for workspace/source-code questions unless the user explicitly asks for external web evidence."
    ],
    tools: {
      web_search: openai.tools.webSearch({
        externalWebAccess: true,
        searchContextSize: "medium"
      })
    }
  };
}

function buildAnthropicBuiltInTools(
  anthropic: ReturnType<typeof createAnthropic>
): AiProviderBuiltInToolInfo {
  return {
    instructions: [
      "Provider built-in web_search is available through Anthropic. Use it only when the user asks for current public web information or when an answer materially depends on external facts that may have changed.",
      "Do not use web_search for workspace/source-code questions unless the user explicitly asks for external web evidence."
    ],
    tools: {
      web_search: anthropic.tools.webSearch_20250305({
        maxUses: 5
      })
    }
  };
}

async function directoryExists(targetPath: string): Promise<boolean> {
  try {
    const stats = await fs.stat(targetPath);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

async function prepareAgentSkillsDirectory(workspaceRootPath: string): Promise<string | null> {
  const packageSkillRootPaths = await listExportedPackageSkillRootPaths();
  const sourceRoots = [
    path.join(workspaceRootPath, ".codex", "skills"),
    path.join(workspaceRootPath, "Notes", ".codex", "skills"),
    ...getIntegralNotesGlobalSkillRootPaths(),
    ...packageSkillRootPaths
  ];
  const existingRoots: Array<{ rootPath: string; skillDirectoryName?: string }> = [];

  for (const sourceRoot of sourceRoots) {
    if (await directoryExists(sourceRoot)) {
      const isPackageSkill = packageSkillRootPaths.includes(sourceRoot);
      existingRoots.push(
        isPackageSkill
          ? { rootPath: path.dirname(sourceRoot), skillDirectoryName: path.basename(sourceRoot) }
          : { rootPath: sourceRoot }
      );
    }
  }

  if (existingRoots.length === 0) {
    return null;
  }

  const targetRoot = path.join(
    os.tmpdir(),
    "integralnotes-ai-skills",
    createHash("sha1").update(path.resolve(workspaceRootPath)).digest("hex").slice(0, 12)
  );
  const seenSkillNames = new Set<string>();
  const copiedDirectoryNames = new Set<string>();
  let copiedSkillCount = 0;

  await fs.rm(targetRoot, { force: true, recursive: true });
  await fs.mkdir(targetRoot, { recursive: true });

  for (const { rootPath: sourceRoot, skillDirectoryName } of existingRoots) {
    const entries = await fs.readdir(sourceRoot, { withFileTypes: true }).catch(() => []);

    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name, "ja"))) {
      if (!entry.isDirectory()) {
        continue;
      }

      if (skillDirectoryName && entry.name !== skillDirectoryName) {
        continue;
      }

      const sourceSkillPath = path.join(sourceRoot, entry.name);
      const skillName = await readSkillName(sourceSkillPath, entry.name);

      if (!skillName) {
        continue;
      }

      const skillKey = normalizeAiSkillNameKey(skillName);

      if (seenSkillNames.has(skillKey)) {
        continue;
      }

      seenSkillNames.add(skillKey);
      const destinationName = createUniqueSkillDirectoryName(entry.name, copiedDirectoryNames);
      await fs.cp(sourceSkillPath, path.join(targetRoot, destinationName), { recursive: true });
      copiedSkillCount += 1;
    }
  }

  return copiedSkillCount > 0 ? targetRoot : null;
}

function createUniqueSkillDirectoryName(name: string, usedNames: Set<string>): string {
  const normalizedName = name.trim().replace(/[^A-Za-z0-9._-]+/gu, "-") || "skill";
  let candidate = normalizedName;
  let suffix = 2;

  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${normalizedName}-${suffix}`;
    suffix += 1;
  }

  usedNames.add(candidate.toLowerCase());
  return candidate;
}

async function readSkillName(skillDirectoryPath: string, fallbackName: string): Promise<string | null> {
  const skillFilePath = path.join(skillDirectoryPath, "SKILL.md");
  const content = await fs.readFile(skillFilePath, "utf8").catch(() => null);

  if (content === null) {
    return null;
  }

  const frontmatterMatch = /^---\s*\n([\s\S]*?)\n---/u.exec(content);
  const frontmatter = frontmatterMatch?.[1] ?? "";
  const nameLine = frontmatter
    .split(/\r?\n/u)
    .map((line) => /^name:\s*(.*)$/u.exec(line))
    .find((match): match is RegExpExecArray => match !== null);
  const name = nameLine?.[1]?.trim().replace(/^["']|["']$/gu, "") || fallbackName;

  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u.test(name) ? name : null;
}

async function collectWorkspaceFiles(
  workspaceRootPath: string,
  readAccess: AiAgentReadAccess
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  let loadedFileCount = 0;

  const walk = async (currentDirectoryPath: string): Promise<void> => {
    if (loadedFileCount >= MAX_WORKSPACE_FILE_COUNT) {
      return;
    }

    let entries: Dirent[];

    try {
      entries = await fs.readdir(currentDirectoryPath, {
        withFileTypes: true
      });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (loadedFileCount >= MAX_WORKSPACE_FILE_COUNT) {
        return;
      }

      const entryPath = path.join(currentDirectoryPath, entry.name);

      if (entry.isDirectory()) {
        if (SKIPPED_WORKSPACE_DIRECTORIES.has(entry.name)) {
          continue;
        }

        await walk(entryPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const relativePath = normalizeRelativeWorkspacePath(workspaceRootPath, entryPath);

      if (!relativePath || !readAccess.canRead(relativePath)) {
        continue;
      }

      const fileContent = await createWorkspaceSnapshotEntry(entryPath, relativePath);

      if (fileContent === null) {
        continue;
      }

      files[relativePath] = fileContent;
      loadedFileCount += 1;
    }
  };

  await walk(workspaceRootPath);
  return files;
}

function normalizeRelativeWorkspacePath(
  workspaceRootPath: string,
  entryPath: string
): string | null {
  const relativePath = path.relative(workspaceRootPath, entryPath);

  if (relativePath.length === 0 || relativePath.startsWith("..")) {
    return null;
  }

  return relativePath.replace(/\\/gu, "/");
}

function normalizeWorkspaceToolPolicy(
  policy?: AiAgentWorkspaceToolPolicy
): Required<AiAgentWorkspaceToolPolicy> {
  return {
    canEditWorkspaceFiles: policy?.canEditWorkspaceFiles ?? true,
    canRunShellCommand: policy?.canRunShellCommand ?? true,
    readDirs: policy?.readDirs ?? [],
    readScope: policy?.readScope ?? "entire-workspace"
  };
}

function createReadAccess(
  context: AiChatContextSummary,
  policy: Required<AiAgentWorkspaceToolPolicy>
): AiAgentReadAccess {
  const activePath = normalizeWorkspaceAccessPath(context.activeRelativePath ?? "");
  const selectedPaths = context.selectedPaths.map(normalizeWorkspaceAccessPath).filter(Boolean);
  const readDirs = policy.readDirs.map(normalizeWorkspaceAccessPath).filter(Boolean);

  switch (policy.readScope) {
    case "current-document-only": {
      return {
        canRead: (relativePath) =>
          activePath.length > 0 && normalizeWorkspaceAccessPath(relativePath) === activePath,
        description: "current document only"
      };
    }

    case "current-document-and-selected-files": {
      const allowedPaths = new Set([activePath, ...selectedPaths].filter(Boolean));
      return {
        canRead: (relativePath) => isAllowedByPathSet(relativePath, allowedPaths),
        description: "current document and selected files"
      };
    }

    case "selected-files": {
      const allowedPaths = new Set(selectedPaths);
      return {
        canRead: (relativePath) => isAllowedByPathSet(relativePath, allowedPaths),
        description: "selected files"
      };
    }

    case "same-folder": {
      const activeDirectory = activePath.length > 0 ? path.posix.dirname(activePath) : "";
      return {
        canRead: (relativePath) => {
          const normalizedPath = normalizeWorkspaceAccessPath(relativePath);
          if (activeDirectory === ".") {
            return !normalizedPath.includes("/");
          }
          return (
            normalizedPath === activeDirectory ||
            normalizedPath.startsWith(`${activeDirectory}/`)
          );
        },
        description: "same folder as active document"
      };
    }

    case "specific-dirs": {
      return {
        canRead: (relativePath) =>
          readDirs.some((directoryPath) =>
            isPathInsideDirectory(normalizeWorkspaceAccessPath(relativePath), directoryPath)
          ),
        description:
          readDirs.length > 0 ? `specific dirs: ${readDirs.join(", ")}` : "specific dirs: none"
      };
    }

    case "entire-workspace":
    default:
      return {
        canRead: () => true,
        description: "entire workspace"
      };
  }
}

function normalizeWorkspaceAccessPath(value: string): string {
  return value
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^\/+/u, "")
    .split("/")
    .filter(Boolean)
    .join("/");
}

function isAllowedByPathSet(relativePath: string, allowedPaths: ReadonlySet<string>): boolean {
  const normalizedPath = normalizeWorkspaceAccessPath(relativePath);

  for (const allowedPath of allowedPaths) {
    if (normalizedPath === allowedPath || isPathInsideDirectory(normalizedPath, allowedPath)) {
      return true;
    }
  }

  return false;
}

function isPathInsideDirectory(relativePath: string, directoryPath: string): boolean {
  return (
    directoryPath.length > 0 &&
    (relativePath === directoryPath || relativePath.startsWith(`${directoryPath}/`))
  );
}

function assertCanReadWorkspacePath(readAccess: AiAgentReadAccess, relativePath: string): void {
  if (!readAccess.canRead(relativePath)) {
    throw new Error(
      `Workspace read scope (${readAccess.description}) does not allow reading: ${relativePath}`
    );
  }
}

async function tryReadWorkspaceTextFile(filePath: string): Promise<string | null> {
  try {
    const buffer = await fs.readFile(filePath);

    if (buffer.length > MAX_WORKSPACE_FILE_SIZE_BYTES || buffer.includes(0)) {
      return null;
    }

    return buffer.toString("utf8");
  } catch {
    return null;
  }
}

async function createWorkspaceSnapshotEntry(
  filePath: string,
  relativePath: string
): Promise<string | null> {
  const textContent = await tryReadWorkspaceTextFile(filePath);

  if (textContent !== null) {
    return textContent;
  }

  const fileStats = await fs.stat(filePath).catch(() => null);

  if (!fileStats?.isFile()) {
    return null;
  }

  return buildWorkspacePlaceholder(relativePath, fileStats.size);
}

function buildWorkspacePlaceholder(relativePath: string, fileSizeBytes: number): string {
  const extension = path.extname(relativePath).toLowerCase();
  const fileKind = IMAGE_FILE_EXTENSIONS.has(extension) ? "image" : "binary-or-unloaded";
  const lines = [
    "[workspace snapshot placeholder]",
    `path: ${relativePath}`,
    `kind: ${fileKind}`,
    `sizeBytes: ${fileSizeBytes}`,
    "note: The file exists in the real workspace, but its binary or oversized contents were not loaded into the bash snapshot.",
    "note: Use find/ls to discover it. If you need to inspect an image by path, call readWorkspaceImage."
  ];

  return lines.join("\n");
}

async function importEsmModule<T>(specifier: string): Promise<T> {
  const importer = new Function("specifier", "return import(specifier);") as (
    nextSpecifier: string
  ) => Promise<T>;

  return importer(specifier);
}

function createPersistentWorkspaceTools(
  workspaceRootPath: string,
  workspaceService: WorkspaceService,
  workspaceVisualRenderService: WorkspaceVisualRenderService,
  getIntegralWorkspaceService?: () => IntegralWorkspaceService | null,
  hostCommandExecutor?: AiHostCommandExecutor,
  hostCommandOptions?: AiAgentHostCommandOptions,
  workspaceToolPolicy: Required<AiAgentWorkspaceToolPolicy> = normalizeWorkspaceToolPolicy(),
  readAccess: AiAgentReadAccess = {
    canRead: () => true,
    description: "entire workspace"
  },
  onWorkspaceMutation?: (event: AiAgentWorkspaceMutationEvent) => Promise<void>
): ToolSet {
  const tools: ToolSet = {
    resolveManagedDataByPath: tool({
      description:
        "Resolve a workspace path to the managed data ID and metadata used by IntegralNotes. Use this before writing itg-notes block inputs from paths. For visible output folders or files such as DTS-xxxx/00_report.html or DTS-xxxx/DTS-xxxx.idts, use this path-based tool instead of resolveManagedDataById.",
      inputSchema: z.object({
        path: z.string().min(1)
      }),
      execute: async ({ path: targetPath }) => {
        const integralWorkspaceService = getIntegralWorkspaceService?.() ?? null;

        if (!integralWorkspaceService) {
          throw new Error("Integral workspace service is not ready.");
        }

        const result = await integralWorkspaceService.resolveManagedDataByPath(targetPath);

        if (!result) {
          throw new Error(`Managed data was not found for path: ${targetPath}`);
        }

        return result;
      }
    }),
    resolveManagedDataById: tool({
      description:
        "Resolve an IntegralNotes managed data ID to its current workspace path and metadata. Use this only for IDs stored in itg-notes inputs/outputs or returned by tools, such as DTS-88E00F4B or FL-12345678. Do not pass visible folder names or file paths; use resolveManagedDataByPath for those.",
      inputSchema: z.object({
        id: z.string().min(1)
      }),
      execute: async ({ id }) => {
        const integralWorkspaceService = getIntegralWorkspaceService?.() ?? null;

        if (!integralWorkspaceService) {
          throw new Error("Integral workspace service is not ready.");
        }

        const result = await integralWorkspaceService.resolveManagedDataById(id);

        if (!result) {
          throw new Error(`Managed data was not found for ID: ${id}`);
        }

        return result;
      }
    }),
    renderWorkspaceDocument: tool({
      description:
        "Render a markdown/html/text workspace file in a hidden browser and return a thumbnail screenshot for visual inspection. Use this when layout, charts, or rendered appearance matter. Pass crop in rendered screenshot pixels to inspect details from a region.",
      inputSchema: z.object({
        crop: IMAGE_CROP_INPUT_SCHEMA.optional(),
        path: z.string().min(1),
        waitMs: z.number().int().min(0).max(5000).optional(),
        width: z.number().int().min(640).max(2200).optional()
      }),
      execute: async ({ crop, path: targetPath, waitMs, width }) => {
        const relativePath = normalizeWorkspaceRelativePath(targetPath);
        assertCanReadWorkspacePath(readAccess, relativePath);
        const renderedImage = await workspaceVisualRenderService.renderWorkspaceDocument(relativePath, {
          waitMs,
          width
        });
        const imagePayload = createModelImagePayloadFromBase64(
          renderedImage.base64Data,
          renderedImage.mediaType,
          crop
        );

        return {
          ...renderedImage,
          ...imagePayload,
          mediaType: imagePayload.mediaType ?? renderedImage.mediaType,
          sourceMediaType: renderedImage.mediaType
        };
      },
      toModelOutput: ({ output }) => {
        const text = `Workspace document rendered thumbnail: ${output.path} (${output.sourceKind}, source ${output.width}x${output.height}, ${output.renderReadiness})`;

        return createImageToolModelOutput(text, output);
      }
    }),
    readWorkspaceImage: tool({
      description:
        "Load an image file from the real workspace and send a thumbnail to the model for visual inspection. Use this when you discover an image path and need to examine the image contents. Pass crop in source image pixels to inspect details from a region.",
      inputSchema: z.object({
        crop: IMAGE_CROP_INPUT_SCHEMA.optional(),
        path: z.string().min(1)
      }),
      execute: async ({ crop, path: targetPath }) => {
        const relativePath = normalizeWorkspaceRelativePath(targetPath);
        assertCanReadWorkspacePath(readAccess, relativePath);
        const absolutePath = resolveWorkspaceAbsolutePath(workspaceRootPath, relativePath);
        const fileStats = await fs.stat(absolutePath).catch(() => null);

        if (!fileStats?.isFile()) {
          throw new Error(`Image file not found: ${relativePath}`);
        }

        if (fileStats.size > MAX_WORKSPACE_IMAGE_SIZE_BYTES) {
          throw new Error(
            `Image file is too large to inspect (${fileStats.size} bytes): ${relativePath}`
          );
        }

        const mediaType = inferWorkspaceImageMediaType(relativePath);

        if (!mediaType) {
          throw new Error(`Unsupported image file type: ${relativePath}`);
        }

        const buffer = await fs.readFile(absolutePath);
        const imagePayload = createModelImagePayloadFromBuffer(buffer, mediaType, crop);

        return {
          ...imagePayload,
          mediaType: imagePayload.mediaType ?? mediaType,
          path: relativePath,
          sourceMediaType: mediaType,
          sizeBytes: fileStats.size
        };
      },
      toModelOutput: ({ output }) => {
        const sourceMediaType =
          typeof output.sourceMediaType === "string" ? output.sourceMediaType : output.mediaType;
        const text = `Workspace image thumbnail loaded: ${output.path} (source ${sourceMediaType}, ${output.sizeBytes} bytes)`;

        return createImageToolModelOutput(text, output);
      }
    }),
    readWorkspaceFile: tool({
      description:
        "Read a UTF-8 text file from the real workspace by path. Use this instead of bash/readFile when you need files generated or updated during the current tool loop.",
      inputSchema: z.object({
        path: z.string().min(1)
      }),
      execute: async ({ path: targetPath }) => {
        const relativePath = normalizeWorkspaceRelativePath(targetPath);
        assertCanReadWorkspacePath(readAccess, relativePath);
        const absolutePath = resolveWorkspaceAbsolutePath(workspaceRootPath, relativePath);
        const fileStats = await fs.stat(absolutePath).catch(() => null);

        if (!fileStats?.isFile()) {
          throw new Error(`Workspace text file not found: ${relativePath}`);
        }

        if (fileStats.size > MAX_WORKSPACE_FILE_SIZE_BYTES) {
          throw new Error(
            `Workspace text file is too large to read (${fileStats.size} bytes): ${relativePath}`
          );
        }

        return {
          content: await fs.readFile(absolutePath, "utf8"),
          modifiedAt: fileStats.mtime.toISOString(),
          path: relativePath,
          sizeBytes: fileStats.size
        };
      }
    }),
  };

  if (workspaceToolPolicy.canEditWorkspaceFiles) {
    tools.appendIntegralBlockToNote = tool({
      description:
        "Append a new IntegralNotes itg-notes block to a Markdown note using the current block catalog defaults. This is preferred over hand-writing YAML when creating a fresh trial or package Python block. Package Python blocks are imported into .packages/<packageId> when needed.",
      inputSchema: z.object({
        blockType: z.string().min(1),
        inputs: z.object({}).catchall(z.union([z.string(), z.null()])).optional(),
        insertAfterBlockId: z.string().optional(),
        markdownHeading: z.string().optional(),
        outputs: z.object({}).catchall(z.union([z.string(), z.null()])).optional(),
        params: z.object({}).catchall(z.unknown()).optional(),
        pluginId: z.string().min(1),
        sourceNotePath: z.string().min(1)
      }),
      execute: async ({
        blockType,
        inputs,
        insertAfterBlockId,
        markdownHeading,
        outputs,
        params,
        pluginId,
        sourceNotePath
      }) => {
        const integralWorkspaceService = getIntegralWorkspaceService?.() ?? null;

        if (!integralWorkspaceService) {
          throw new Error("Integral workspace service is not ready.");
        }

        const relativePath = normalizeWorkspaceRelativePath(sourceNotePath);
        assertCanReadWorkspacePath(readAccess, relativePath);

        let importedPackageId: string | null = null;
        let definition = await findBlockTypeDefinition(
          integralWorkspaceService,
          pluginId,
          blockType
        );

        if (!definition) {
          throw new Error(`block definition was not found: ${pluginId}/${blockType}`);
        }

        if (definition.pythonPackage && !definition.pythonPackage.imported) {
          const imported = await importPackageScriptsForPythonBlock(
            workspaceRootPath,
            definition.blockType,
            {
              overwrite: false
            }
          );
          importedPackageId = imported.packageId;
          definition = await findBlockTypeDefinition(
            integralWorkspaceService,
            definition.pluginId,
            definition.blockType
          );

          if (!definition) {
            throw new Error(`block definition was not found after package import: ${pluginId}/${blockType}`);
          }
        }

        const block = createAgentInitialIntegralBlock(definition, {
          inputs,
          outputs,
          outputRoot: null,
          params
        });
        const blockMarkdown = toIntegralCodeBlock(serializeIntegralBlockContent(block));
        const note = await workspaceService.readNote(relativePath);
        const nextContent = insertIntegralBlockMarkdown(note.content, {
          blockMarkdown,
          insertAfterBlockId: insertAfterBlockId?.trim() || null,
          markdownHeading: markdownHeading?.trim() || null
        });
        const validation = await validateWorkspaceMarkdownWrite(
          nextContent,
          getIntegralWorkspaceService
        );

        if (validation) {
          return {
            block,
            blockId: block.id ?? null,
            blockMarkdown,
            importedPackageId,
            notePath: relativePath,
            noteSaved: false,
            validationIssues: validation.issues,
            validationMessage: validation.message,
            validationStatus: "error" as const
          };
        }

        const savedNote = await workspaceService.saveNote(relativePath, nextContent);

        return {
          block,
          blockId: block.id ?? null,
          blockMarkdown,
          importedPackageId,
          noteModifiedAt: savedNote.modifiedAt,
          notePath: savedNote.relativePath,
          noteSaved: true,
          validationStatus: "ok" as const
        };
      }
    });

    tools.runAnalysisBlock = tool({
      description:
        "Execute an existing visible IntegralNotes itg-notes analysis block from a Markdown note by sourceNotePath and blockId. The tool runs the same executeIntegralBlock pipeline used by the UI, including runtime-plugin blocks such as shimadzu-lc/run-sequence. shimadzu-lc/run-sequence can operate real LC hardware through LabSolutions Sync, so run it only when the user has explicitly asked you to execute that specific LC trial or has clearly approved it. The tool replaces the block YAML with execution outputs, appends generated report/log embeds to the note, saves the note, and returns created datasets plus generated HTML report paths. Use renderWorkspaceDocument on returned htmlReportPaths when you need to inspect charts such as chromatograms.",
      inputSchema: z.object({
        blockId: z.string().min(1),
        purpose: z.string().optional(),
        sourceNotePath: z.string().min(1)
      }),
      execute: async ({ blockId, purpose, sourceNotePath }) => {
        const relativePath = normalizeWorkspaceRelativePath(sourceNotePath);
        let errorStage = "prepare";

        try {
          const integralWorkspaceService = getIntegralWorkspaceService?.() ?? null;

          if (!integralWorkspaceService) {
            throw new Error("Integral workspace service is not ready.");
          }

          errorStage = "read-note";
          assertCanReadWorkspacePath(readAccess, relativePath);
          const note = await workspaceService.readNote(relativePath);
          const match = findIntegralBlockById(note.content, blockId);

          if (!match) {
            throw new Error(`itg-notes block was not found: ${relativePath} / ${blockId}`);
          }

          errorStage = "execute-block";
          const result = await integralWorkspaceService.executeBlock({
            block: match.block,
            sourceNotePath: relativePath
          });
          const executionLogMarkdown = result.executionLogMarkdownTarget?.trim()
            ? `![](${result.executionLogMarkdownTarget.trim()})`
            : "";
          const appendedMarkdown = [executionLogMarkdown, result.workNoteMarkdownToAppend ?? ""]
            .filter((value) => value.trim().length > 0)
            .join("\n\n");
          const appendedMarkdownTargets = extractMarkdownImageTargets(appendedMarkdown);
          const htmlReportPaths = appendedMarkdownTargets.filter(isHtmlWorkspaceTarget);

          errorStage = "apply-result";
          const nextContent = applyIntegralExecutionResultToMarkdown(note.content, match, result);

          errorStage = "validate-note";
          const validation = await validateWorkspaceMarkdownWrite(
            nextContent,
            getIntegralWorkspaceService
          );

          if (validation) {
            return {
              appendedMarkdownTargets,
              block: result.block,
              blockId,
              createdDatasets: result.createdDatasets,
              executionStatus: result.status,
              finishedAt: result.finishedAt,
              htmlReportPaths,
              logLines: result.logLines,
              notePath: relativePath,
              noteSaved: false,
              purpose: purpose?.trim() ?? null,
              startedAt: result.startedAt,
              summary: result.summary,
              updatedReferenceFiles: result.updatedReferenceFiles,
              validationIssues: validation.issues,
              validationMessage: validation.message,
              validationStatus: "error" as const
            };
          }

          errorStage = "save-note";
          const savedNote = await workspaceService.saveNote(relativePath, nextContent);

          return {
            appendedMarkdownTargets,
            block: result.block,
            blockId,
            createdDatasets: result.createdDatasets,
            executionStatus: result.status,
            finishedAt: result.finishedAt,
            htmlReportPaths,
            logLines: result.logLines,
            noteModifiedAt: savedNote.modifiedAt,
            notePath: savedNote.relativePath,
            noteSaved: true,
            purpose: purpose?.trim() ?? null,
            startedAt: result.startedAt,
            summary: result.summary,
            updatedReferenceFiles: result.updatedReferenceFiles,
            validationStatus: "ok" as const
          };
        } catch (error) {
          const errorMessage = toStreamErrorMessage(error);
          const now = new Date().toISOString();

          return {
            appendedMarkdownTargets: [],
            blockId,
            createdDatasets: [],
            errorMessage,
            errorStage,
            executionStatus: "error" as const,
            finishedAt: now,
            htmlReportPaths: [],
            logLines: [errorMessage],
            notePath: relativePath,
            noteSaved: false,
            purpose: purpose?.trim() ?? null,
            startedAt: now,
            summary: `Integral block execution failed at ${errorStage}.`,
            updatedReferenceFiles: [],
            validationStatus: "ok" as const
          };
        }
      }
    });

    tools.writeWorkspaceFile = tool({
      description:
        "Persist UTF-8 text changes to a real workspace file. Use this for actual saves; bash/writeFile is preview-only. Markdown files are validated before save; if validation fails, the file is not saved and the validation error is returned.",
      inputSchema: z.object({
        content: z.string(),
        createIfMissing: z.boolean().default(false),
        path: z.string().min(1)
      }),
      execute: async ({ content, createIfMissing, path: targetPath }) => {
        const relativePath = normalizeWorkspaceRelativePath(targetPath);
        const absolutePath = resolveWorkspaceAbsolutePath(workspaceRootPath, relativePath);
        const fileStats = await fs.stat(absolutePath).catch(() => null);
        const existed = fileStats !== null;

        if (fileStats?.isDirectory()) {
          throw new Error(`Cannot write directory: ${relativePath}`);
        }

        if (!existed && !createIfMissing) {
          throw new Error(`Target file does not exist: ${relativePath}`);
        }

        if (path.extname(relativePath).toLowerCase() === ".md") {
          const validation = await validateWorkspaceMarkdownWrite(
            content,
            getIntegralWorkspaceService
          );

          if (validation) {
            return {
              path: relativePath,
              saved: false,
              validationIssues: validation.issues,
              validationMessage: validation.message,
              validationStatus: "error" as const
            };
          }
        }

        let workspaceSyncError: string | undefined;

        if (path.extname(relativePath).toLowerCase() === ".md" && existed) {
          const note = await workspaceService.saveNote(relativePath, content);

          try {
            await onWorkspaceMutation?.({
              relativePath: note.relativePath,
              source: "writeWorkspaceFile"
            });
          } catch (error) {
            workspaceSyncError = toStreamErrorMessage(error);
          }

          return {
            created: false,
            path: note.relativePath,
            saved: true,
            ...(workspaceSyncError ? { workspaceSyncError } : {})
          };
        }

        await fs.mkdir(path.dirname(absolutePath), { recursive: true });
        await fs.writeFile(absolutePath, content, "utf8");

        try {
          await onWorkspaceMutation?.({
            relativePath,
            source: "writeWorkspaceFile"
          });
        } catch (error) {
          workspaceSyncError = toStreamErrorMessage(error);
        }

        return {
          created: !existed,
          path: relativePath,
          saved: true,
          ...(workspaceSyncError ? { workspaceSyncError } : {})
        };
      }
    });
  }

  if (workspaceToolPolicy.canRunShellCommand && hostCommandExecutor) {
    tools.runShellCommand = tool({
      description:
        "Run a real PowerShell-compatible command in the user's workspace after explicit user approval. Use this when a live command is needed, such as running tests, scripts, package installers, or workspace-generating commands. The user sees and can edit or reject the command before execution. Provide a concise purpose so the user can judge the request.",
      inputSchema: z.object({
        command: z.string().min(1),
        purpose: z.string().min(1),
        timeoutSeconds: z.number().int().min(1).optional(),
        workingDirectory: z.string().optional()
      }),
      execute: async ({ command, purpose, timeoutSeconds, workingDirectory }) =>
        hostCommandExecutor.execute(
          {
            command,
            purpose,
            ...(typeof timeoutSeconds === "number" ? { timeoutSeconds } : {}),
            ...(typeof workingDirectory === "string" ? { workingDirectory } : {})
          },
          {
            shellExecutablePath: hostCommandOptions?.shellExecutablePath ?? null
          }
        )
    });
  }

  return tools;
}

function hasSuccessfulToolCall(toolName: string): (options: {
  steps: ReadonlyArray<{
    readonly toolCalls: ReadonlyArray<{ readonly toolCallId: string; readonly toolName: string }>;
    readonly toolResults: ReadonlyArray<{
      readonly output: unknown;
      readonly toolCallId: string;
      readonly toolName: string;
    }>;
  }>;
}) => boolean {
  return ({ steps }) => {
    for (const step of steps) {
      const resultsByCallId = new Map(
        step.toolResults.map((result) => [result.toolCallId, result] as const)
      );

      for (const toolCall of step.toolCalls) {
        const result = resultsByCallId.get(toolCall.toolCallId);

        if (
          toolCall.toolName === toolName &&
          result &&
          determineToolTraceStatus(toolCall.toolName, result.output) === "success"
        ) {
          return true;
        }
      }
    }

    return false;
  };
}

function toModelMessage(message: AiChatMessage): ModelMessage | null {
  if (message.role === "tool") {
    return null;
  }

  if (message.role === "assistant") {
    return {
      content: message.text,
      role: "assistant"
    };
  }

  const userText = buildModelUserMessageText(message.text, message.skillInvocations ?? []);

  if (message.attachments && message.attachments.length > 0) {
    return {
      content: [
        {
          text: userText,
          type: "text"
        },
        ...message.attachments.map((attachment) => ({
          image: attachment.dataUrl,
          type: "image" as const
        }))
      ],
      role: "user"
    };
  }

  return {
    content: userText,
    role: "user"
  };
}

function buildModelUserMessageText(
  text: string,
  skillInvocations: readonly AiChatSkillInvocation[]
): string {
  if (skillInvocations.length === 0) {
    return text;
  }

  return [
    `Explicit skills requested: ${skillInvocations.map((skill) => skill.name).join(", ")}`,
    "",
    text
  ].join("\n");
}

function buildToolTrace(
  steps: Array<{
    stepNumber: number;
    toolCalls: Array<{ input: unknown; toolCallId: string; toolName: string }>;
    toolResults: Array<{ input: unknown; output: unknown; toolCallId: string; toolName: string }>;
  }>
): AiChatToolTraceEntry[] {
  const entries: AiChatToolTraceEntry[] = [];

  for (const step of steps) {
    const resultsByCallId = new Map(
      step.toolResults.map((result) => [result.toolCallId, result] as const)
    );

    for (const toolCall of step.toolCalls) {
      const toolResult = resultsByCallId.get(toolCall.toolCallId);
      entries.push({
        inputSummary: summarizeToolInput(toolCall.toolName, toolCall.input),
        outputSummary: summarizeToolOutput(toolCall.toolName, toolResult?.output),
        status: determineToolTraceStatus(toolCall.toolName, toolResult?.output),
        stepNumber: step.stepNumber,
        toolName: toolCall.toolName
      });
    }
  }

  return entries;
}

function determineToolTraceStatus(
  toolName: string,
  output: unknown
): "error" | "success" {
  if (
    toolName === "writeWorkspaceFile" &&
    isRecord(output) &&
    output.validationStatus === "error"
  ) {
    return "error";
  }

  if (
    toolName === "insertMarkdownAtCursor" &&
    isRecord(output) &&
    output.validationStatus === "error"
  ) {
    return "error";
  }

  if (
    toolName === "insertPythonBlock" &&
    isRecord(output) &&
    output.validationStatus === "error"
  ) {
    return "error";
  }

  if (
    toolName === "createPythonBlockDraft" &&
    isRecord(output) &&
    output.validationStatus === "error"
  ) {
    return "error";
  }

  if (
    toolName === "appendIntegralBlockToNote" &&
    isRecord(output) &&
    output.validationStatus === "error"
  ) {
    return "error";
  }

  if (toolName === "runShellCommand" && isRecord(output)) {
    if (output.status === "approved") {
      return typeof output.exitCode === "number" && output.exitCode === 0 ? "success" : "error";
    }

    return "error";
  }

  if (toolName === "runAnalysisBlock") {
    if (!isRecord(output)) {
      return "error";
    }

    if (output.validationStatus === "error") {
      return "error";
    }

    return output.executionStatus === "success" ? "success" : "error";
  }

  if (toolName === "bash" && isRecord(output) && typeof output.exitCode === "number") {
    return output.exitCode === 0 ? "success" : "error";
  }

  if (
    toolName === "renderWorkspaceDocument" &&
    isRecord(output) &&
    typeof output.renderReadiness === "string"
  ) {
    return output.renderReadiness.startsWith("timeout:") ? "error" : "success";
  }

  return output === undefined ? "error" : "success";
}

function collectUpdatedWorkspaceRelativePaths(
  steps: ReadonlyArray<{
    readonly toolResults?: ReadonlyArray<{
      readonly output: unknown;
      readonly toolName: string;
    }>;
  }>
): string[] {
  const paths = new Set<string>();
  const addPath = (value: unknown): void => {
    if (typeof value !== "string" || value.trim().length === 0) {
      return;
    }

    paths.add(normalizeWorkspaceRelativePath(value));
  };

  for (const step of steps) {
    for (const result of step.toolResults ?? []) {
      const output = result.output;

      if (!isRecord(output)) {
        continue;
      }

      if (
        result.toolName === "writeWorkspaceFile" &&
        output.saved === true &&
        output.validationStatus !== "error"
      ) {
        addPath(output.path);
        continue;
      }

      if (
        result.toolName === "appendIntegralBlockToNote" &&
        output.noteSaved === true &&
        output.validationStatus !== "error"
      ) {
        addPath(output.notePath);
        continue;
      }

      if (
        result.toolName === "runAnalysisBlock" &&
        output.noteSaved === true &&
        output.validationStatus !== "error"
      ) {
        addPath(output.notePath);

        if (Array.isArray(output.updatedReferenceFiles)) {
          output.updatedReferenceFiles.forEach(addPath);
        }
      }
    }
  }

  return Array.from(paths);
}

function summarizeToolInput(toolName: string, input: unknown): string {
  if (toolName === "runShellCommand" && isRecord(input)) {
    const command = typeof input.command === "string" ? input.command : "";
    const purpose = typeof input.purpose === "string" ? input.purpose : "";
    const workingDirectory =
      typeof input.workingDirectory === "string" && input.workingDirectory.trim().length > 0
        ? ` @ ${input.workingDirectory.trim()}`
        : "";

    return truncateTraceText(
      [purpose.trim(), `${command.trim()}${workingDirectory}`].filter(Boolean).join(" | ")
    );
  }

  if (toolName === "bash" && isRecord(input) && typeof input.command === "string") {
    return truncateTraceText(input.command);
  }

  if (toolName === "runAnalysisBlock" && isRecord(input)) {
    const sourceNotePath =
      typeof input.sourceNotePath === "string" ? input.sourceNotePath : "(unknown note)";
    const blockId = typeof input.blockId === "string" ? input.blockId : "(unknown block)";
    const purpose =
      typeof input.purpose === "string" && input.purpose.trim().length > 0
        ? ` | ${truncateTraceText(input.purpose.trim())}`
        : "";

    return `${sourceNotePath} / ${blockId}${purpose}`;
  }

  if (toolName === "appendIntegralBlockToNote" && isRecord(input)) {
    const sourceNotePath =
      typeof input.sourceNotePath === "string" ? input.sourceNotePath : "(unknown note)";
    const pluginId = typeof input.pluginId === "string" ? input.pluginId : "(unknown plugin)";
    const blockType = typeof input.blockType === "string" ? input.blockType : "(unknown block)";
    const after =
      typeof input.insertAfterBlockId === "string" && input.insertAfterBlockId.trim().length > 0
        ? ` after ${input.insertAfterBlockId.trim()}`
        : "";

    return `${sourceNotePath} / ${pluginId}/${blockType}${after}`;
  }

  if (toolName === "web_search") {
    if (isRecord(input) && typeof input.query === "string" && input.query.trim().length > 0) {
      return truncateTraceText(input.query.trim());
    }

    return "provider web search";
  }

  if (toolName === "skill" && isRecord(input)) {
    const skillName = ["skillName", "skill", "name", "id"]
      .map((key) => input[key])
      .find((value) => typeof value === "string" && value.trim().length > 0);

    return typeof skillName === "string" ? `skill: ${skillName.trim()}` : "skill invocation";
  }

  if ((toolName === "readFile" || toolName === "writeFile" || toolName === "writeWorkspaceFile") && isRecord(input)) {
    const pathValue = typeof input.path === "string" ? input.path : "(unknown path)";

    if (toolName === "writeFile" || toolName === "writeWorkspaceFile") {
      const contentLength =
        typeof input.content === "string" || Buffer.isBuffer(input.content)
          ? input.content.length
          : null;

      return contentLength === null ? pathValue : `${pathValue} (${contentLength} chars)`;
    }

    return pathValue;
  }

  if (toolName === "readWorkspaceImage" && isRecord(input) && typeof input.path === "string") {
    return input.path;
  }

  if (toolName === "renderWorkspaceDocument" && isRecord(input) && typeof input.path === "string") {
    const pathValue = input.path;
    const widthValue =
      typeof input.width === "number" && Number.isFinite(input.width) ? ` @${input.width}px` : "";
    const waitValue =
      typeof input.waitMs === "number" && Number.isFinite(input.waitMs)
        ? ` wait ${input.waitMs}ms`
        : "";

    return `${pathValue}${widthValue}${waitValue}`;
  }

  if (toolName === "resolveManagedDataByPath" && isRecord(input) && typeof input.path === "string") {
    return input.path;
  }

  if (toolName === "resolveManagedDataById" && isRecord(input) && typeof input.id === "string") {
    return input.id;
  }

  if (toolName === "insertPythonBlock" && isRecord(input)) {
    const scriptPath = typeof input.scriptPath === "string" ? input.scriptPath : "(unknown script)";
    const functionName =
      typeof input.functionName === "string" ? input.functionName : "(unknown function)";

    return `${scriptPath}:${functionName}`;
  }

  if (toolName === "createPythonBlockDraft" && isRecord(input)) {
    const scriptPath = typeof input.scriptPath === "string" ? input.scriptPath : "(unknown script)";
    const functionName =
      typeof input.functionName === "string" ? input.functionName : "(unknown function)";

    return `${scriptPath}:${functionName}`;
  }

  if (toolName === "insertMarkdownAtCursor" && isRecord(input)) {
    const textLength = typeof input.text === "string" ? input.text.length : null;

    return textLength === null ? "markdown insertion" : `${textLength} chars`;
  }

  return summarizeUnknownValue(input);
}

function summarizeToolOutput(toolName: string, output: unknown): string {
  if (toolName === "runShellCommand" && isRecord(output)) {
    const status = typeof output.status === "string" ? output.status : "unknown";
    const exitCode =
      typeof output.exitCode === "number"
        ? `exit ${output.exitCode}`
        : output.exitCode === null
          ? "exit null"
          : "exit ?";
    const edited = output.edited === true ? "edited" : "original";
    const stdout =
      typeof output.stdout === "string" && output.stdout.trim().length > 0
        ? `stdout: ${truncateTraceText(output.stdout.trim())}`
        : null;
    const stderr =
      typeof output.stderr === "string" && output.stderr.trim().length > 0
        ? `stderr: ${truncateTraceText(output.stderr.trim())}`
        : null;
    const reason =
      typeof output.reason === "string" && output.reason.trim().length > 0
        ? `reason: ${truncateTraceText(output.reason.trim())}`
        : null;

    return [status, exitCode, edited, stdout, stderr, reason].filter(isDefined).join(" | ");
  }

  if (toolName === "bash" && isRecord(output)) {
    const exitCode =
      typeof output.exitCode === "number" ? `exit ${output.exitCode}` : "exit ?";
    const stdout =
      typeof output.stdout === "string" && output.stdout.trim().length > 0
        ? `stdout: ${truncateTraceText(output.stdout.trim())}`
        : null;
    const stderr =
      typeof output.stderr === "string" && output.stderr.trim().length > 0
        ? `stderr: ${truncateTraceText(output.stderr.trim())}`
        : null;

    return [exitCode, stdout, stderr].filter(isDefined).join(" | ");
  }

  if (toolName === "web_search") {
    return summarizeProviderWebSearchOutput(output);
  }

  if (toolName === "skill") {
    return summarizeSkillToolOutput(output);
  }

  if (toolName === "runAnalysisBlock" && !isRecord(output)) {
    return "error | no structured result returned";
  }

  if (toolName === "runAnalysisBlock" && isRecord(output)) {
    const status = typeof output.executionStatus === "string" ? output.executionStatus : "unknown";
    const noteSaved = output.noteSaved === true ? "note saved" : "note not saved";
    const summary =
      typeof output.summary === "string" && output.summary.trim().length > 0
        ? truncateTraceText(output.summary.trim())
        : null;
    const datasets = Array.isArray(output.createdDatasets)
      ? `${output.createdDatasets.length} dataset(s)`
      : null;
    const htmlReports = Array.isArray(output.htmlReportPaths) && output.htmlReportPaths.length > 0
      ? `html: ${output.htmlReportPaths
          .filter((entry): entry is string => typeof entry === "string")
          .slice(0, 3)
          .join(", ")}`
      : null;
    const validation =
      output.validationStatus === "error" && typeof output.validationMessage === "string"
        ? `validation: ${truncateTraceText(output.validationMessage)}`
        : null;
    const errorStage =
      typeof output.errorStage === "string" && output.errorStage.trim().length > 0
        ? `stage: ${truncateTraceText(output.errorStage)}`
        : null;
    const errorMessage =
      typeof output.errorMessage === "string" && output.errorMessage.trim().length > 0
        ? `error: ${truncateTraceText(output.errorMessage)}`
        : null;

    return [status, noteSaved, datasets, htmlReports, summary, validation, errorStage, errorMessage]
      .filter(isDefined)
      .join(" | ");
  }

  if (toolName === "readFile" && isRecord(output) && typeof output.content === "string") {
    return `${output.content.length} chars`;
  }

  if (toolName === "readWorkspaceFile" && isRecord(output) && typeof output.path === "string") {
    const contentLength = typeof output.content === "string" ? output.content.length : null;
    const sizeBytes = typeof output.sizeBytes === "number" ? `${output.sizeBytes} bytes` : null;

    return [output.path, contentLength !== null ? `${contentLength} chars` : null, sizeBytes]
      .filter(isDefined)
      .join(" | ");
  }

  if (toolName === "writeFile" && isRecord(output) && typeof output.success === "boolean") {
    return output.success ? "overlay preview updated" : "write reported failure";
  }

  if (toolName === "writeWorkspaceFile" && isRecord(output) && typeof output.path === "string") {
    if (output.validationStatus === "error" && typeof output.validationMessage === "string") {
      return JSON.stringify({
        path: output.path,
        validationMessage: output.validationMessage,
        validationStatus: "error"
      });
    }

    const created =
      typeof output.created === "boolean" ? (output.created ? "created" : "updated") : "saved";

    return `${created}: ${output.path}`;
  }

  if (
    toolName === "insertPythonBlock" &&
    isRecord(output) &&
    output.validationStatus === "error" &&
    typeof output.validationMessage === "string"
  ) {
    return JSON.stringify({
      functionName: typeof output.functionName === "string" ? output.functionName : "",
      scriptPath: typeof output.scriptPath === "string" ? output.scriptPath : "",
      validationMessage: output.validationMessage,
      validationStatus: "error"
    });
  }

  if (
    toolName === "insertPythonBlock" &&
    isRecord(output) &&
    typeof output.scriptPath === "string" &&
    typeof output.functionName === "string"
  ) {
    const summary =
      typeof output.summary === "string" && output.summary.trim().length > 0
        ? ` | ${truncateTraceText(output.summary.trim())}`
        : "";

    return `${output.scriptPath}:${output.functionName}${summary}`;
  }

  if (
    toolName === "insertMarkdownAtCursor" &&
    isRecord(output) &&
    output.validationStatus === "error" &&
    typeof output.validationMessage === "string"
  ) {
    return JSON.stringify({
      validationMessage: output.validationMessage,
      validationStatus: "error"
    });
  }

  if (
    toolName === "insertMarkdownAtCursor" &&
    isRecord(output) &&
    typeof output.text === "string"
  ) {
    return JSON.stringify({
      summary: typeof output.summary === "string" ? output.summary : "",
      text: output.text
    });
  }

  if (
    toolName === "createPythonBlockDraft" &&
    isRecord(output) &&
    output.validationStatus === "error" &&
    typeof output.validationMessage === "string"
  ) {
    return JSON.stringify({
      functionName: typeof output.functionName === "string" ? output.functionName : "",
      scriptPath: typeof output.scriptPath === "string" ? output.scriptPath : "",
      validationMessage: output.validationMessage,
      validationStatus: "error"
    });
  }

  if (
    toolName === "createPythonBlockDraft" &&
    isRecord(output) &&
    typeof output.markdown === "string"
  ) {
    return `${output.markdown.length} chars`;
  }

  if (
    toolName === "appendIntegralBlockToNote" &&
    isRecord(output) &&
    output.validationStatus === "error" &&
    typeof output.validationMessage === "string"
  ) {
    return JSON.stringify({
      blockId: typeof output.blockId === "string" ? output.blockId : null,
      notePath: typeof output.notePath === "string" ? output.notePath : "",
      validationMessage: output.validationMessage,
      validationStatus: "error"
    });
  }

  if (
    toolName === "appendIntegralBlockToNote" &&
    isRecord(output) &&
    typeof output.notePath === "string"
  ) {
    const blockId = typeof output.blockId === "string" ? output.blockId : null;
    const importedPackageId =
      typeof output.importedPackageId === "string" ? `imported package: ${output.importedPackageId}` : null;
    const noteSaved = output.noteSaved === true ? "note saved" : "note not saved";

    return [output.notePath, blockId, noteSaved, importedPackageId].filter(isDefined).join(" | ");
  }

  if (toolName === "readWorkspaceImage" && isRecord(output) && typeof output.path === "string") {
    const mediaType =
      typeof output.sourceMediaType === "string"
        ? output.sourceMediaType
        : typeof output.mediaType === "string"
          ? output.mediaType
          : "image/*";
    const sizeBytes =
      typeof output.sizeBytes === "number" ? `${output.sizeBytes} bytes` : "size unknown";
    const modelBytes =
      typeof output.modelImageBytes === "number" ? ` | model ${output.modelImageBytes} bytes` : "";
    const modelDimensions =
      typeof output.modelImageWidth === "number" && typeof output.modelImageHeight === "number"
        ? ` | ${output.modelImageWidth}x${output.modelImageHeight} thumbnail`
        : "";
    const crop =
      isRecord(output.crop) &&
      typeof output.crop.x === "number" &&
      typeof output.crop.y === "number" &&
      typeof output.crop.width === "number" &&
      typeof output.crop.height === "number"
        ? ` | crop ${output.crop.x},${output.crop.y},${output.crop.width}x${output.crop.height}`
        : "";

    return `${output.path} | ${mediaType} | ${sizeBytes}${modelBytes}${modelDimensions}${crop}`;
  }

  if (toolName === "renderWorkspaceDocument" && isRecord(output) && typeof output.path === "string") {
    const sourceKind =
      typeof output.sourceKind === "string" ? output.sourceKind : "document";
    const width =
      typeof output.width === "number" && Number.isFinite(output.width) ? output.width : "?";
    const height =
      typeof output.height === "number" && Number.isFinite(output.height) ? output.height : "?";
    const renderReadiness =
      typeof output.renderReadiness === "string" && output.renderReadiness.trim().length > 0
        ? output.renderReadiness.trim()
        : "rendered";
    const modelBytes =
      typeof output.modelImageBytes === "number" ? ` | model ${output.modelImageBytes} bytes` : "";
    const modelDimensions =
      typeof output.modelImageWidth === "number" && typeof output.modelImageHeight === "number"
        ? ` | ${output.modelImageWidth}x${output.modelImageHeight} thumbnail`
        : "";
    const crop =
      isRecord(output.crop) &&
      typeof output.crop.x === "number" &&
      typeof output.crop.y === "number" &&
      typeof output.crop.width === "number" &&
      typeof output.crop.height === "number"
        ? ` | crop ${output.crop.x},${output.crop.y},${output.crop.width}x${output.crop.height}`
        : "";

    return `${output.path} | ${sourceKind} | source ${width}x${height} | ${renderReadiness}${modelBytes}${modelDimensions}${crop}`;
  }

  if (
    (toolName === "resolveManagedDataByPath" || toolName === "resolveManagedDataById") &&
    isRecord(output) &&
    typeof output.id === "string" &&
    typeof output.path === "string"
  ) {
    return `${output.id} -> ${output.path}`;
  }

  return summarizeUnknownValue(output);
}

function summarizeSkillToolOutput(output: unknown): string {
  if (isRecord(output)) {
    const skillName = ["skillName", "skill", "name", "id"]
      .map((key) => output[key])
      .find((value) => typeof value === "string" && value.trim().length > 0);
    const summary = ["summary", "description", "message"]
      .map((key) => output[key])
      .find((value) => typeof value === "string" && value.trim().length > 0);

    return [skillName, summary]
      .filter((value): value is string => typeof value === "string")
      .map((value) => truncateTraceText(value))
      .join(" | ") || summarizeUnknownValue(output);
  }

  return summarizeUnknownValue(output);
}

function summarizeProviderWebSearchOutput(output: unknown): string {
  if (Array.isArray(output)) {
    const sources = output
      .map((item) => {
        if (!isRecord(item)) {
          return null;
        }

        const title = typeof item.title === "string" ? item.title.trim() : "";
        const url = typeof item.url === "string" ? item.url.trim() : "";

        return [title, url].filter(Boolean).join(" ");
      })
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .slice(0, 3);

    return truncateTraceText(
      [`${output.length} search result(s)`, ...sources].filter(Boolean).join(" | ")
    );
  }

  if (isRecord(output)) {
    const action = isRecord(output.action)
      ? [
          typeof output.action.type === "string" ? output.action.type : null,
          typeof output.action.query === "string" ? output.action.query : null,
          typeof output.action.url === "string" ? output.action.url : null
        ]
          .filter(isDefined)
          .join(": ")
      : null;
    const sources = Array.isArray(output.sources)
      ? output.sources
          .map((source) =>
            isRecord(source) && typeof source.url === "string" ? source.url.trim() : null
          )
          .filter((value): value is string => typeof value === "string" && value.length > 0)
          .slice(0, 3)
      : [];

    const summary = [action, ...sources].filter(isDefined).join(" | ");

    return summary.length > 0 ? truncateTraceText(summary) : summarizeUnknownValue(output);
  }

  return summarizeUnknownValue(output);
}

function summarizeUnknownValue(value: unknown): string {
  if (value === undefined) {
    return "(no result)";
  }

  if (typeof value === "string") {
    return truncateTraceText(value);
  }

  try {
    return truncateTraceText(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function truncateTraceText(value: string): string {
  const normalized = value.replace(/\s+/gu, " ").trim();

  if (normalized.length <= 180) {
    return normalized;
  }

  return `${normalized.slice(0, 177).trimEnd()}...`;
}

function toStreamErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function buildFallbackAssistantText(
  toolTrace: readonly AiChatToolTraceEntry[],
  finishReason: string | null
): string {
  if (toolTrace.length === 0) {
    return "";
  }

  const recentEntries = toolTrace.slice(-3);
  const lines = [
    "モデルの最終テキストが空だったため、tool 実行結果を要約します。"
  ];

  if (finishReason) {
    lines.push(`finish: ${finishReason}`);
  }

  for (const entry of recentEntries) {
    lines.push(`${entry.toolName}: ${entry.outputSummary}`);
  }

  const latestErrorEntry = [...toolTrace].reverse().find((entry) => entry.status === "error");

  if (latestErrorEntry) {
    lines.push(`latest error: ${latestErrorEntry.toolName}: ${latestErrorEntry.outputSummary}`);
  }

  return lines.join("\n");
}

async function validateWorkspaceMarkdownWrite(
  content: string,
  getIntegralWorkspaceService?: () => IntegralWorkspaceService | null
): Promise<MarkdownWriteValidationFailure | null> {
  const integralWorkspaceService = getIntegralWorkspaceService?.() ?? null;
  const assetCatalog = integralWorkspaceService
    ? await integralWorkspaceService.listAssetCatalog()
    : undefined;
  const validation = validateMarkdownDocument(content, { assetCatalog });

  if (validation.ok) {
    return null;
  }

  return {
    issues: validation.issues,
    message: [
      "Markdown validation に失敗したため、writeWorkspaceFile は保存しませんでした。",
      formatMarkdownValidationIssues(validation.issues)
    ].join("\n")
  };
}

async function findBlockTypeDefinition(
  integralWorkspaceService: IntegralWorkspaceService,
  pluginId: string,
  blockType: string
): Promise<IntegralBlockTypeDefinition | null> {
  const catalog = await integralWorkspaceService.listAssetCatalog();
  return (
    catalog.blockTypes.find(
      (candidate) => candidate.pluginId === pluginId && candidate.blockType === blockType
    ) ??
    findPackagePythonBlockAliasDefinition(pluginId, blockType, catalog.blockTypes) ??
    null
  );
}

function findPackagePythonBlockAliasDefinition(
  pluginId: string,
  blockType: string,
  definitions: readonly IntegralBlockTypeDefinition[]
): IntegralBlockTypeDefinition | null {
  const normalizedPluginId = pluginId.trim();
  const normalizedBlockType = normalizePackageBlockAliasValue(blockType);

  if (!normalizedPluginId || !normalizedBlockType) {
    return null;
  }

  return (
    definitions.find((definition) => {
      const packageId = definition.pythonPackage?.packageId;

      return (
        packageId === normalizedPluginId &&
        createPackagePythonBlockAliases(definition.blockType, packageId).has(normalizedBlockType)
      );
    }) ?? null
  );
}

function createPackagePythonBlockAliases(blockType: string, packageId: string): Set<string> {
  const canonical = normalizePackageBlockAliasValue(blockType);
  const packagePrefix = `.packages/${packageId}/`;
  const aliases = new Set<string>();
  const add = (value: string): void => {
    const normalized = normalizePackageBlockAliasValue(value);

    if (normalized.length > 0) {
      aliases.add(normalized);
    }
  };

  add(canonical);

  const relative = canonical.startsWith(packagePrefix)
    ? canonical.slice(packagePrefix.length)
    : canonical;
  const withoutScripts = relative.startsWith("scripts/")
    ? relative.slice("scripts/".length)
    : relative;

  for (const value of [relative, withoutScripts]) {
    add(value);
    add(`${packageId}/${value}`);
  }

  for (const value of [canonical, relative, withoutScripts]) {
    const separatorIndex = value.lastIndexOf(":");
    const scriptPath = separatorIndex >= 0 ? value.slice(0, separatorIndex) : value;
    const functionName = separatorIndex >= 0 ? value.slice(separatorIndex + 1) : "";
    const withoutExtension = scriptPath.endsWith(".py")
      ? scriptPath.slice(0, -".py".length)
      : scriptPath;

    add(scriptPath);
    add(withoutExtension);

    if (functionName.length > 0) {
      add(`${withoutExtension}:${functionName}`);
    }

    add(`${packageId}/${scriptPath}`);
    add(`${packageId}/${withoutExtension}`);

    if (functionName.length > 0) {
      add(`${packageId}/${withoutExtension}:${functionName}`);
    }
  }

  return aliases;
}

function normalizePackageBlockAliasValue(value: string): string {
  return value
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^\/+/u, "")
    .replace(/^workspace\/+/u, "")
    .replace(/\/+/gu, "/");
}

function createAgentInitialIntegralBlock(
  definition: IntegralBlockTypeDefinition,
  options: {
    inputs?: Record<string, string | null>;
    outputRoot?: string | null;
    outputs?: Record<string, string | null>;
    params?: Record<string, unknown>;
  }
): IntegralBlockDocument {
  const block = createInitialIntegralBlock(definition, {
    outputRoot: options.outputRoot ?? null
  });
  const rawParams = {
    ...block.params,
    ...(options.params ?? {})
  };

  return {
    ...block,
    inputs: {
      ...block.inputs,
      ...(options.inputs ?? {})
    },
    outputs: {
      ...block.outputs,
      ...(options.outputs ?? {})
    },
    params:
      definition.source === "external-plugin"
        ? rawParams
        : normalizeIntegralParams(rawParams, definition.paramsSchema)
  };
}

const FOLLOWING_INTEGRAL_BLOCK_PROJECTION_PATTERN =
  /^(?:(?:\r?\n){2}(?:(?:!\[\]\([^\r\n)]*\))|(?:```(?:integral-error|integral-log)\r?\n[\s\S]*?\r?\n```)))+/u;

function insertIntegralBlockMarkdown(
  markdown: string,
  options: {
    blockMarkdown: string;
    insertAfterBlockId: string | null;
    markdownHeading: string | null;
  }
): string {
  const insertedMarkdown = [options.markdownHeading, options.blockMarkdown]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join("\n\n");
  const insertionIndex = options.insertAfterBlockId
    ? resolveIntegralBlockInsertionIndex(markdown, options.insertAfterBlockId)
    : markdown.length;

  return insertMarkdownAtIndex(markdown, insertionIndex, insertedMarkdown);
}

function resolveIntegralBlockInsertionIndex(markdown: string, blockId: string): number {
  const match = findIntegralBlockById(markdown, blockId);

  if (!match) {
    return markdown.length;
  }

  const afterBlock = markdown.slice(match.endIndex);
  const projectionMatch = FOLLOWING_INTEGRAL_BLOCK_PROJECTION_PATTERN.exec(afterBlock);

  return match.endIndex + (projectionMatch?.[0].length ?? 0);
}

function insertMarkdownAtIndex(markdown: string, insertionIndex: number, insertedMarkdown: string): string {
  const before = markdown.slice(0, insertionIndex).replace(/\s*$/u, "");
  const after = markdown.slice(insertionIndex).replace(/^\s*/u, "");
  const parts = [before, insertedMarkdown.trim(), after].filter((value) => value.length > 0);

  return `${parts.join("\n\n")}\n`;
}

function isHtmlWorkspaceTarget(target: string): boolean {
  const pathPart = target.split("#", 1)[0]?.trim().toLowerCase() ?? "";
  return pathPart.endsWith(".html") || pathPart.endsWith(".htm");
}

type ImageCropInput = z.infer<typeof IMAGE_CROP_INPUT_SCHEMA>;

interface NormalizedImageCrop {
  height: number;
  width: number;
  x: number;
  y: number;
}

interface ModelImagePayload {
  base64Data: string | null;
  crop?: NormalizedImageCrop;
  mediaType: string | null;
  modelImageBytes: number;
  modelImageHeight?: number;
  modelImageWidth?: number;
  omittedReason?: string;
  originalHeight?: number;
  originalWidth?: number;
  thumbnail: true;
}

function createModelImagePayloadFromBuffer(
  buffer: Buffer,
  mediaType: string,
  crop?: ImageCropInput
): ModelImagePayload {
  const image = nativeImage.createFromBuffer(buffer);

  if (image.isEmpty()) {
    return {
      base64Data: null,
      mediaType: null,
      modelImageBytes: 0,
      omittedReason: `Could not decode ${mediaType} as a raster image for thumbnailing.`,
      thumbnail: true
    };
  }

  return createThumbnailModelImagePayload(image, crop);
}

function createModelImagePayloadFromBase64(
  base64Data: string,
  mediaType: string,
  crop?: ImageCropInput
): ModelImagePayload {
  return createModelImagePayloadFromBuffer(Buffer.from(base64Data, "base64"), mediaType, crop);
}

function createThumbnailModelImagePayload(
  sourceImage: ReturnType<typeof nativeImage.createFromBuffer>,
  requestedCrop?: ImageCropInput
): ModelImagePayload {
  const sourceSize = sourceImage.getSize();
  const originalWidth = Math.max(1, Math.round(sourceSize.width));
  const originalHeight = Math.max(1, Math.round(sourceSize.height));
  const crop = normalizeImageCrop(requestedCrop, originalWidth, originalHeight);

  if (requestedCrop && !crop) {
    return {
      base64Data: null,
      mediaType: null,
      modelImageBytes: 0,
      omittedReason: `Requested crop is outside the source image (${originalWidth}x${originalHeight}).`,
      originalHeight,
      originalWidth,
      thumbnail: true
    };
  }

  const image = crop ? sourceImage.crop(crop) : sourceImage;
  const targetOriginalWidth = crop?.width ?? originalWidth;
  const targetOriginalHeight = crop?.height ?? originalHeight;
  const originalLongestEdge = Math.max(targetOriginalWidth, targetOriginalHeight);
  const startingEdge = Math.min(MODEL_IMAGE_THUMBNAIL_MAX_EDGE, originalLongestEdge);
  const minimumEdge = Math.min(MODEL_IMAGE_THUMBNAIL_MIN_EDGE, startingEdge);
  let targetEdge = startingEdge;
  let fallback: ModelImagePayload | null = null;

  while (targetEdge >= minimumEdge) {
    const scale = targetEdge / originalLongestEdge;
    const width = Math.max(1, Math.round(targetOriginalWidth * scale));
    const height = Math.max(1, Math.round(targetOriginalHeight * scale));
    const resizedImage =
      width === targetOriginalWidth && height === targetOriginalHeight
        ? image
        : image.resize({ height, quality: "good", width });

    for (const quality of MODEL_IMAGE_THUMBNAIL_QUALITIES) {
      const thumbnailBuffer = resizedImage.toJPEG(quality);
      const payload: ModelImagePayload = {
        base64Data: thumbnailBuffer.toString("base64"),
        crop: crop ?? undefined,
        mediaType: "image/jpeg",
        modelImageBytes: thumbnailBuffer.length,
        modelImageHeight: height,
        modelImageWidth: width,
        originalHeight,
        originalWidth,
        thumbnail: true
      };
      fallback = payload;

      if (thumbnailBuffer.length <= MODEL_IMAGE_THUMBNAIL_MAX_BYTES) {
        return payload;
      }
    }

    if (targetEdge === minimumEdge) {
      break;
    }

    targetEdge = Math.max(minimumEdge, Math.floor(targetEdge * 0.75));
  }

  return (
    fallback ?? {
      base64Data: null,
      mediaType: null,
      modelImageBytes: 0,
      omittedReason: "Could not create an image thumbnail.",
      originalHeight,
      originalWidth,
      thumbnail: true
    }
  );
}

function normalizeImageCrop(
  crop: ImageCropInput | undefined,
  sourceWidth: number,
  sourceHeight: number
): NormalizedImageCrop | null {
  if (!crop) {
    return null;
  }

  const left = Math.max(0, Math.min(sourceWidth, crop.x));
  const top = Math.max(0, Math.min(sourceHeight, crop.y));
  const right = Math.max(left, Math.min(sourceWidth, crop.x + crop.width));
  const bottom = Math.max(top, Math.min(sourceHeight, crop.y + crop.height));
  const width = right - left;
  const height = bottom - top;

  if (width < 1 || height < 1) {
    return null;
  }

  return {
    height,
    width,
    x: left,
    y: top
  };
}

function formatModelImagePayloadSummary(payload: ModelImagePayload): string {
  const sourceDimensions =
    typeof payload.originalWidth === "number" && typeof payload.originalHeight === "number"
      ? `source ${payload.originalWidth}x${payload.originalHeight}`
      : null;
  const cropSummary = payload.crop
    ? `crop x=${payload.crop.x}, y=${payload.crop.y}, w=${payload.crop.width}, h=${payload.crop.height}`
    : null;

  if (payload.omittedReason) {
    return ["image omitted", payload.omittedReason, sourceDimensions, cropSummary]
      .filter(isDefined)
      .join("; ");
  }

  if (!payload.base64Data || !payload.mediaType) {
    return ["image omitted", sourceDimensions, cropSummary].filter(isDefined).join("; ");
  }

  const modelDimensions =
    typeof payload.modelImageWidth === "number" && typeof payload.modelImageHeight === "number"
      ? `model ${payload.modelImageWidth}x${payload.modelImageHeight}`
      : null;

  return [
    `thumbnail ${payload.mediaType}`,
    modelDimensions,
    `${payload.modelImageBytes} bytes`,
    sourceDimensions,
    cropSummary
  ]
    .filter(isDefined)
    .join("; ");
}

function createImageToolModelOutput(text: string, payload: ModelImagePayload) {
  const summary = formatModelImagePayloadSummary(payload);

  if (!payload.base64Data || !payload.mediaType) {
    return {
      type: "text" as const,
      value: `${text}. ${summary}`
    };
  }

  return {
    type: "content" as const,
    value: [
      {
        text: `${text}. ${summary}`,
        type: "text" as const
      },
      {
        data: payload.base64Data,
        mediaType: payload.mediaType,
        type: "image-data" as const
      }
    ]
  };
}

function isDefined<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null;
}

function normalizeWorkspaceRelativePath(targetPath: string): string {
  return targetPath
    .trim()
    .replace(/^[\\/]+/gu, "")
    .split(/[\\/]+/u)
    .filter(Boolean)
    .join("/");
}

function resolveWorkspaceAbsolutePath(workspaceRootPath: string, targetPath: string): string {
  const absolutePath = path.resolve(workspaceRootPath, ...targetPath.split("/").filter(Boolean));
  const normalizedRelativePath = path.relative(workspaceRootPath, absolutePath);

  if (normalizedRelativePath.startsWith("..") || path.isAbsolute(normalizedRelativePath)) {
    throw new Error(`Path escapes workspace root: ${targetPath}`);
  }

  return absolutePath;
}

function inferWorkspaceImageMediaType(targetPath: string): string | null {
  switch (path.extname(targetPath).toLowerCase()) {
    case ".avif":
      return "image/avif";
    case ".bmp":
      return "image/bmp";
    case ".gif":
      return "image/gif";
    case ".heic":
      return "image/heic";
    case ".heif":
      return "image/heif";
    case ".jpeg":
    case ".jpg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".svg":
      return "image/svg+xml";
    case ".webp":
      return "image/webp";
    default:
      return null;
  }
}
