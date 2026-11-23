import { Router, Request, Response } from "express";
import { requireAdmin, type AuthenticatedRequest } from "../../common/auth.middleware.js";
import { sendError } from "../discounts/discounts.router.js";
import {
  audiencePreview,
  cancelEmailCampaign,
  createEmailCampaign,
  deleteEmailCampaign,
  emailCampaignSchema,
  getEmailCampaign,
  listEmailCampaigns,
  listRecipients,
  queueEmailCampaign,
  retryFailedRecipients,
  segmentSchema,
  sendSchema,
  sendTestEmail,
  updateEmailCampaign,
} from "./emailCampaigns.service.js";
import { kickEmailWorker } from "./emailWorker.js";
import { salesDashboard } from "./sales.service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = ["Draft", "Scheduled", "Sending", "Completed", "Cancelled"];
const RECIPIENT_STATUSES = ["Pending", "Sending", "Sent", "Failed", "Skipped", "Cancelled"];

function idOr404(req: Request, res: Response): string | null {
  const id = String(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id);
  if (!UUID.test(id)) {
    res.status(404).json({ status: "error", message: "Email campaign not found" });
    return null;
  }
  return id;
}

// ---------------------------------------------------------------------------------------------
// /api/v1/admin/email-campaigns
// ---------------------------------------------------------------------------------------------

export const adminEmailCampaignsRouter = Router();
adminEmailCampaignsRouter.use(requireAdmin);

adminEmailCampaignsRouter.get("/", async (req: Request, res: Response) => {
  try {
    const status = typeof req.query.status === "string" && STATUSES.includes(req.query.status) ? req.query.status : undefined;
    const result = await listEmailCampaigns({ status, page: Number(req.query.page) || 1, limit: Number(req.query.limit) || 20 });
    return res.json({ status: "success", data: result.items, pagination: result.pagination });
  } catch (error) {
    return sendError(res, error, "email campaigns list");
  }
});

// Audience size before anything is created: ?discountCampaignId=&segment=
adminEmailCampaignsRouter.get("/audience", async (req: Request, res: Response) => {
  try {
    const id = String(req.query.discountCampaignId || "");
    if (!UUID.test(id)) return res.status(400).json({ status: "error", message: "Choose a sale", errors: { discountCampaignId: ["Choose a sale"] } });
    const segment = segmentSchema.parse(req.query.segment);
    return res.json({ status: "success", data: await audiencePreview(id, segment) });
  } catch (error) {
    return sendError(res, error, "audience preview");
  }
});

adminEmailCampaignsRouter.post("/", async (req: Request, res: Response) => {
  try {
    const input = emailCampaignSchema.parse(req.body);
    const created = await createEmailCampaign(input, (req as AuthenticatedRequest).user?.id ?? null);
    return res.status(201).json({ status: "success", message: "Email saved as a draft.", data: created });
  } catch (error) {
    return sendError(res, error, "email campaign create");
  }
});

adminEmailCampaignsRouter.get("/:id", async (req: Request, res: Response) => {
  const id = idOr404(req, res);
  if (!id) return;
  try {
    return res.json({ status: "success", data: await getEmailCampaign(id) });
  } catch (error) {
    return sendError(res, error, "email campaign detail");
  }
});

adminEmailCampaignsRouter.get("/:id/recipients", async (req: Request, res: Response) => {
  const id = idOr404(req, res);
  if (!id) return;
  try {
    const status = typeof req.query.status === "string" && RECIPIENT_STATUSES.includes(req.query.status) ? req.query.status : undefined;
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 100) : undefined;
    const result = await listRecipients(id, { status, q, page: Number(req.query.page) || 1, limit: Number(req.query.limit) || 25 });
    return res.json({ status: "success", data: result.items, pagination: result.pagination });
  } catch (error) {
    return sendError(res, error, "recipients");
  }
});

adminEmailCampaignsRouter.put("/:id", async (req: Request, res: Response) => {
  const id = idOr404(req, res);
  if (!id) return;
  try {
    const input = emailCampaignSchema.parse(req.body);
    return res.json({ status: "success", message: "Email updated.", data: await updateEmailCampaign(id, input) });
  } catch (error) {
    return sendError(res, error, "email campaign update");
  }
});

adminEmailCampaignsRouter.delete("/:id", async (req: Request, res: Response) => {
  const id = idOr404(req, res);
  if (!id) return;
  try {
    return res.json({ status: "success", message: "Draft deleted.", data: await deleteEmailCampaign(id) });
  } catch (error) {
    return sendError(res, error, "email campaign delete");
  }
});

// A test always goes to the signed-in admin's own address (never to an address typed in the request).
adminEmailCampaignsRouter.post("/:id/test", async (req: Request, res: Response) => {
  const id = idOr404(req, res);
  if (!id) return;
  try {
    const email = (req as AuthenticatedRequest).user!.email;
    const result = await sendTestEmail(id, email);
    const message =
      result.status === "Sent" ? `Test sent to ${email}.` : `The test was recorded but not delivered (${result.error || result.status}). Check Admin > Emails.`;
    return res.json({ status: "success", message, data: result });
  } catch (error) {
    return sendError(res, error, "test send");
  }
});

adminEmailCampaignsRouter.post("/:id/send", async (req: Request, res: Response) => {
  const id = idOr404(req, res);
  if (!id) return;
  try {
    const { scheduledAt } = sendSchema.parse(req.body ?? {});
    const result = await queueEmailCampaign(id, scheduledAt);
    const message =
      result.status === "Scheduled"
        ? "Email scheduled."
        : result.status === "Completed"
        ? "No customers matched right now, so nothing was sent."
        : `Sending to ${result.recipientCount} customer${result.recipientCount === 1 ? "" : "s"} in the background.`;
    return res.json({ status: "success", message, data: result });
  } catch (error) {
    return sendError(res, error, "send");
  }
});

adminEmailCampaignsRouter.post("/:id/cancel", async (req: Request, res: Response) => {
  const id = idOr404(req, res);
  if (!id) return;
  try {
    return res.json({ status: "success", message: "Email cancelled. Messages already sent cannot be recalled.", data: await cancelEmailCampaign(id) });
  } catch (error) {
    return sendError(res, error, "cancel");
  }
});

adminEmailCampaignsRouter.post("/:id/retry-failed", async (req: Request, res: Response) => {
  const id = idOr404(req, res);
  if (!id) return;
  try {
    const result = await retryFailedRecipients(id);
    return res.json({ status: "success", message: result.retried ? `Retrying ${result.retried} failed email(s).` : "There is nothing to retry.", data: result });
  } catch (error) {
    return sendError(res, error, "retry");
  }
});

// "Process the queue now" (the worker also runs on its own; this only nudges it).
adminEmailCampaignsRouter.post("/:id/process", async (req: Request, res: Response) => {
  const id = idOr404(req, res);
  if (!id) return;
  kickEmailWorker();
  return res.status(202).json({ status: "success", message: "The queue is being processed." });
});

// ---------------------------------------------------------------------------------------------
// /api/v1/admin/sales
// ---------------------------------------------------------------------------------------------

export const adminSalesRouter = Router();
adminSalesRouter.use(requireAdmin);

adminSalesRouter.get("/dashboard", async (req: Request, res: Response) => {
  try {
    return res.json({ status: "success", data: await salesDashboard(Number(req.query.days) || 30) });
  } catch (error) {
    return sendError(res, error, "sales dashboard");
  }
});
