// backend/controllers/agentController.ts
import { Request, Response } from "express";
import mongoose, { Schema, Document, Model, Types } from "mongoose";
import { randomUUID } from "crypto";

export interface AgentStepTrace {
  stepIndex: number;
  nodeOrAgent: string;
  toolName?: string | null;
  summary: string;
  timestamp?: string | Date;
}

export interface ProposedAction {
  toolName: string;
  actionSummary: string;
  payload: Record<string, unknown>;
}

export interface IAgentRun extends Document {
  threadId: string;
  userId: string;
  status: "running" | "awaiting_approval" | "completed" | "failed" | "rejected";
  prompt: string;
  steps: AgentStepTrace[];
  pendingApprovalId: Types.ObjectId | null;
  output: Record<string, unknown> | string | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface IAgentApproval extends Document {
  runId: Types.ObjectId;
  threadId: string;
  userId: string;
  toolName: string;
  actionSummary: string;
  proposedPayload: Record<string, unknown>;
  status: "pending" | "approved" | "rejected";
  decisionNote: string | null;
  decidedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface PythonAgentInvokeResponse {
  status: "completed" | "awaiting_approval" | "failed";
  steps?: AgentStepTrace[];
  proposedAction?: ProposedAction | null;
  output?: Record<string, unknown> | string | null;
  error?: string | null;
}

const AgentStepSchema = new Schema<AgentStepTrace>(
  {
    stepIndex: { type: Number, required: true },
    nodeOrAgent: { type: String, required: true },
    toolName: { type: String, default: null },
    summary: { type: String, required: true },
    timestamp: { type: Date, default: () => new Date() },
  },
  { _id: false }
);

const AgentRunSchema = new Schema<IAgentRun>(
  {
    threadId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    status: {
      type: String,
      enum: ["running", "awaiting_approval", "completed", "failed", "rejected"],
      default: "running",
    },
    prompt: { type: String, required: true },
    steps: { type: [AgentStepSchema], default: [] },
    pendingApprovalId: { type: Schema.Types.ObjectId, default: null },
    output: { type: Schema.Types.Mixed, default: null },
    error: { type: String, default: null },
  },
  { timestamps: true }
);

const AgentApprovalSchema = new Schema<IAgentApproval>(
  {
    runId: { type: Schema.Types.ObjectId, ref: "AgentRun", required: true, index: true },
    threadId: { type: String, required: true },
    userId: { type: String, required: true, index: true },
    toolName: { type: String, required: true },
    actionSummary: { type: String, required: true },
    proposedPayload: { type: Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
    },
    decisionNote: { type: String, default: null },
    decidedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

const AgentRunModel: Model<IAgentRun> =
  mongoose.models.AgentRun || mongoose.model<IAgentRun>("AgentRun", AgentRunSchema);

const AgentApprovalModel: Model<IAgentApproval> =
  mongoose.models.AgentApproval ||
  mongoose.model<IAgentApproval>("AgentApproval", AgentApprovalSchema);

function extractUserId(req: Request): string | null {
  const reqAny = req as any;
  const candidate =
    reqAny.user?.id ??
    reqAny.user?.sub ??
    reqAny.user?.userId ??
    req.header("x-user-id") ??
    req.body?.userId;

  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim();
  }
  return null;
}

function readSingleParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) {
    return value[0] ?? "";
  }
  return value ?? "";
}


function getAgentGatewayConfig() {
  const baseUrl = (
    process.env.PYTHON_AGENT_URL ||
    process.env.FASTAPI_AGENT_URL ||
    "http://127.0.0.1:8000"
  ).replace(/\/+$/, "");

  const internalKey = (
    process.env.AGENT_INTERNAL_API_KEY ||
    process.env.AGENT_INTERNAL_KEY ||
    ""
  ).trim();

  return { baseUrl, internalKey };
}

async function callPythonAgent<T>(
  path: string,
  body: Record<string, unknown>
): Promise<T> {
  const { baseUrl, internalKey } = getAgentGatewayConfig();
  if (!internalKey) {
    throw new Error("AGENT_INTERNAL_API_KEY is not configured");
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Agent-Internal-Key": internalKey,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Python agent ${path} returned ${response.status}: ${text}`);
  }

  return (await response.json()) as T;
}

function toApprovalSummary(doc: IAgentApproval) {
  return {
    id: doc._id.toString(),
    runId: doc.runId.toString(),
    threadId: doc.threadId,
    toolName: doc.toolName,
    actionSummary: doc.actionSummary,
    proposedPayload: doc.proposedPayload,
    status: doc.status,
    decisionNote: doc.decisionNote,
    decidedAt: doc.decidedAt,
    createdAt: doc.createdAt,
  };
}

function toRunResponse(run: IAgentRun, approval?: IAgentApproval | null) {
  return {
    id: run._id.toString(),
    threadId: run.threadId,
    userId: run.userId,
    status: run.status,
    prompt: run.prompt,
    steps: run.steps ?? [],
    pendingApproval:
      approval && approval.status === "pending" ? toApprovalSummary(approval) : null,
    output: run.output ?? null,
    error: run.error ?? null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

async function applyPythonOutcome(
  run: IAgentRun,
  pyResponse: PythonAgentInvokeResponse
) {
  if (Array.isArray(pyResponse.steps) && pyResponse.steps.length > 0) {
    run.steps = pyResponse.steps.map((step, idx) => ({
      stepIndex: step.stepIndex ?? idx,
      nodeOrAgent: step.nodeOrAgent,
      toolName: step.toolName ?? null,
      summary: step.summary,
      timestamp: step.timestamp ? new Date(step.timestamp) : new Date(),
    }));
  }

  if (pyResponse.status === "awaiting_approval") {
    if (!pyResponse.proposedAction) {
      run.status = "failed";
      run.error = "Agent paused for approval without proposedAction";
      run.pendingApprovalId = null;
      await run.save();
      return toRunResponse(run);
    }

    const approval = await AgentApprovalModel.create({
      runId: run._id,
      threadId: run.threadId,
      userId: run.userId,
      toolName: pyResponse.proposedAction.toolName,
      actionSummary: pyResponse.proposedAction.actionSummary,
      proposedPayload: pyResponse.proposedAction.payload ?? {},
      status: "pending",
      decisionNote: null,
      decidedAt: null,
    });

    run.status = "awaiting_approval";
    run.pendingApprovalId = approval._id;
    await run.save();
    return toRunResponse(run, approval);
  }

  if (pyResponse.status === "failed") {
    run.status = "failed";
    run.pendingApprovalId = null;
    run.error = pyResponse.error || "Agent execution failed";
    await run.save();
    return toRunResponse(run);
  }

  run.status = "completed";
  run.pendingApprovalId = null;
  run.output = pyResponse.output ?? null;
  run.error = null;
  await run.save();
  return toRunResponse(run);
}

export const startAgentRun = async (req: Request, res: Response): Promise<any> => {
  const userId = extractUserId(req);
  if (!userId) {
    return res.status(401).json({ message: "Authenticated user ID is missing" });
  }

  const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.trim() : "";
  if (!prompt) {
    return res.status(400).json({ message: "prompt is required" });
  }

  const threadId =
    typeof req.body?.threadId === "string" && req.body.threadId.trim()
      ? req.body.threadId.trim()
      : `thread_${randomUUID()}`;

  const run = await AgentRunModel.create({
    threadId,
    userId,
    status: "running",
    prompt,
    steps: [],
    pendingApprovalId: null,
    output: null,
    error: null,
  });

  try {
    const pyResponse = await callPythonAgent<PythonAgentInvokeResponse>(
      "/api/agent/invoke",
      {
        runId: run._id.toString(),
        threadId,
        userId,
        prompt,
        context: req.body?.context ?? {},
      }
    );

    const dto = await applyPythonOutcome(run, pyResponse);
    return res.status(200).json(dto);
  } catch (err: any) {
    run.status = "failed";
    run.error = err?.message || "Agent invocation failed";
    await run.save();
    return res.status(502).json(toRunResponse(run));
  }
};

export const listAgentRuns = async (req: Request, res: Response): Promise<any> => {
  const userId = extractUserId(req);
  if (!userId) {
    return res.status(401).json({ message: "Authenticated user ID is missing" });
  }

  const rawLimit = Number(req.query.limit ?? 20);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100)
    : 20;

  const runs = await AgentRunModel.find({ userId })
    .sort({ createdAt: -1 })
    .limit(limit)
    .exec();

  const pendingIds = runs
    .map((r) => r.pendingApprovalId)
    .filter((id): id is Types.ObjectId => Boolean(id));

  const approvals = pendingIds.length
    ? await AgentApprovalModel.find({ _id: { $in: pendingIds }, userId }).exec()
    : [];

  const byId = new Map(approvals.map((a) => [a._id.toString(), a]));
  return res.json(
    runs.map((run) =>
      toRunResponse(
        run,
        run.pendingApprovalId ? byId.get(run.pendingApprovalId.toString()) ?? null : null
      )
    )
  );
};

export const getAgentRunById = async (req: Request, res: Response): Promise<any> => {
  const userId = extractUserId(req);
  if (!userId) {
    return res.status(401).json({ message: "Authenticated user ID is missing" });
  }

  const runId = readSingleParam(req.params.runId);
  if (!Types.ObjectId.isValid(runId)) {
    return res.status(400).json({ message: "Invalid run ID" });
  }

  const run = await AgentRunModel.findById(runId).exec();
  if (!run) {
    return res.status(404).json({ message: "Agent run not found" });
  }
  if (run.userId !== userId) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const approval = run.pendingApprovalId
    ? await AgentApprovalModel.findOne({
        _id: run.pendingApprovalId,
        userId,
      }).exec()
    : null;

  return res.json(toRunResponse(run, approval));
};

export const listPendingApprovals = async (
  req: Request,
  res: Response
): Promise<any> => {
  const userId = extractUserId(req);
  if (!userId) {
    return res.status(401).json({ message: "Authenticated user ID is missing" });
  }

  const approvals = await AgentApprovalModel.find({ userId, status: "pending" })
    .sort({ createdAt: -1 })
    .exec();

  return res.json(approvals.map(toApprovalSummary));
};

export const resolveAgentApproval = async (
  req: Request,
  res: Response
): Promise<any> => {
  const userId = extractUserId(req);
  if (!userId) {
    return res.status(401).json({ message: "Authenticated user ID is missing" });
  }

  const decision = req.body?.decision;
  const note = typeof req.body?.note === "string" ? req.body.note.trim() : undefined;

  const approvalId = readSingleParam(req.params.approvalId);
  if (!Types.ObjectId.isValid(approvalId)) {
    return res.status(400).json({ message: "Invalid approval ID" });
  }

  if (decision !== "approve" && decision !== "reject") {
    return res
      .status(400)
      .json({ message: 'decision must be "approve" or "reject"' });
  }

  const existing = await AgentApprovalModel.findById(approvalId).exec();
  if (!existing) {
    return res.status(404).json({ message: "Approval request not found" });
  }
  if (existing.userId !== userId) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const nextStatus = decision === "approve" ? "approved" : "rejected";
  const claimed = await AgentApprovalModel.findOneAndUpdate(
    { _id: existing._id, userId, status: "pending" },
    {
      $set: {
        status: nextStatus,
        decisionNote: note || null,
        decidedAt: new Date(),
      },
    },
    { new: true }
  ).exec();

  if (!claimed) {
    return res
      .status(409)
      .json({ message: `Approval request is already ${existing.status}` });
  }

  const run = await AgentRunModel.findById(claimed.runId).exec();
  if (!run) {
    return res.status(404).json({ message: "Associated agent run not found" });
  }

  if (decision === "reject") {
    run.status = "rejected";
    run.pendingApprovalId = null;
    run.output = { approved: false, reason: note || "Action rejected by user" };
    await run.save();
    return res.json(toRunResponse(run, claimed));
  }

  run.status = "running";
  run.pendingApprovalId = null;
  await run.save();

  try {
    const pyResponse = await callPythonAgent<PythonAgentInvokeResponse>(
      "/api/agent/resume",
      {
        runId: run._id.toString(),
        threadId: run.threadId,
        userId,
        approvalId: claimed._id.toString(),
        approved: true,
        payload: claimed.proposedPayload ?? {},
        note,
      }
    );

    const dto = await applyPythonOutcome(run, pyResponse);
    return res.status(200).json(dto);
  } catch (err: any) {
    run.status = "failed";
    run.error = err?.message || "Resuming agent run failed";
    await run.save();
    return res.status(502).json(toRunResponse(run));
  }
};